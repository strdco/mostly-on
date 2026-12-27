// Seed operation: puts a managed database on a new secondary (or re-seeds an
// existing one) so that log shipping can take over.
//
//   base          pick the newest FULL (+ its newest DIFF) whose log chain to now is
//                 complete, or take a DIFF or a FULL on the primary (source "auto"
//                 chooses the quickest, seed-source.js)
//   prepare       check the target; take an existing database offline if the
//                 user confirmed the overwrite; derive MOVE targets from
//                 RESTORE FILELISTONLY and the target's default paths
//   restore_full  RESTORE DATABASE ... WITH NORECOVERY, MOVE ...
//   restore_diff  RESTORE DATABASE ... (differential) WITH NORECOVERY
//   hand_over     verify the copy and mark the secondary as shipping
//
// The seed holds the restore:<target> lock for its whole run, so the restore
// loop for that secondary waits, while backups on the primary carry on.
import * as databases from '../../store/repos/databases.js';
import * as serversRepo from '../../store/repos/servers.js';
import * as backups from '../../store/repos/backups.js';
import * as opsRepo from '../../store/repos/operations.js';
import * as events from '../../store/repos/events.js';
import * as inspect from '../../sql/inspect.js';
import * as P from '../../sql/privileged.js';
import * as health from '../health.js';
import { sqlErrorText } from '../../sql/pool.js';
import { startBackup, recordBackupFile, ensureDir, uniqueRelPath } from '../backup.js';
import { createOperation, runOperation } from '../operations.js';
import { tryAcquire, holders, BusyError } from '../locks.js';
import * as forks from '../../store/repos/forks.js';
import { newestBaseOnLineage, chainGap } from '../chain.js';
import { planSource, filesOf } from '../seed-source.js';
import * as L from '../../lsn.js';
import { formatBytes } from '../../../public/dom.js';
import { restoreFile, refreshFileStatus, confirmOnDisk } from '../restore.js';
import { buildMoves, undoFilePath } from '../restore-plan.js';
import { checkLive, nudge } from '../restore-loop.js';
import { restoreCompatibility } from '../../sqlversion.js';
import { translatePath, backupRelDir } from '../../paths.js';
import { isBackupOnly, isSystemName, dbLabel } from '../backup-rules.js';
import { pathOpts } from '../context.js';
import { publish } from '../../bus.js';
import { nowIso } from '../../store/db.js';

export const SOURCES = ['auto', 'new_full', 'new_diff', 'latest'];
const SOURCE_TEXT = { auto: 'the backup that is quickest to start from', new_full: 'a fresh FULL backup', new_diff: 'the newest FULL and a fresh DIFF backup', latest: 'the latest FULL (+ DIFF)' };
export const RESTORE_MODES = ['norecovery', 'standby'];
const WAIT_FOR_BACKUP_MS = 30 * 60_000;

function fail(status, message, details) {
    return Object.assign(new Error(message), { status, expose: true, details });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Everything the UI needs to offer a seed of `databaseId` onto a server, and
 * the checks the seed itself relies on. Throws (with an HTTP status) when
 * the seed is impossible.
 */
/** Why a backups-only database cannot have secondaries, in plain words. */
export function backupOnlyNoSecondaries(db) {
    return isSystemName(db.name)
        ? `${dbLabel(db)} is a system database: Mostly-On only backs it up, so it cannot have secondaries.`
        : `${dbLabel(db)} is managed as backups only (it was not in FULL recovery when Mostly-On started managing it), so it cannot have secondaries. To log ship it, switch it to FULL recovery, stop managing it, then manage it again.`;
}

export async function seedPreflight(databaseId, targetServerId, { reseed = false } = {}) {
    const db = databases.get(databaseId);
    if (!db || db.status !== 'managed') throw fail(404, 'Database is not managed');
    if (isBackupOnly(db)) throw fail(409, backupOnlyNoSecondaries(db));
    const primary = databases.primaryOf(db.id);
    if (!primary) throw fail(409, `${db.name} has no primary`);
    const target = serversRepo.get(targetServerId);
    if (!target) throw fail(404, 'Server not found');
    if (target.id === primary.server_id) throw fail(409, `${target.name} is the primary of ${db.name}`);
    if (databases.find(db.name, target.id)?.status === 'managed') {
        throw fail(409, `${target.name} has its own database called ${db.name}, which Mostly-On backs up there. A secondary would overwrite it.`);
    }
    if (!target.enabled) throw fail(409, `Server ${target.name} is disabled`);
    const existing = databases.replica(db.id, target.id);
    if (existing?.role === 'diverged' && !reseed) {
        throw fail(409, `${target.name} holds an old, out-of-sync copy of ${db.name}. Use Reinitialize on it instead, which can keep a safety backup of that copy first.`);
    }
    if (reseed && !existing) throw fail(409, `${target.name} has no copy of ${db.name} yet; use Add secondary instead`);
    const primaryServer = serversRepo.get(primary.server_id);
    const ph = health.getHealth(primaryServer.id);
    const th = health.getHealth(target.id);
    if (!ph?.ok) throw fail(503, `Primary ${primaryServer.name} is unreachable`);
    if (!th?.ok) throw fail(503, `Server ${target.name} is unreachable`);

    let live;
    try {
        live = await inspect.dbRestoreState(target.id, db.name);
    } catch (err) {
        throw fail(503, `Cannot inspect ${target.name}: ${sqlErrorText(err)}`);
    }
    let standbyPath = null;
    try {
        standbyPath = undoFilePath(target, db.name);
    } catch {
        /* reported through standbyPath: null */
    }
    return {
        db,
        primaryServer,
        target,
        replica: existing || null,
        compat: restoreCompatibility(ph.info?.majorVersion, th.info?.majorVersion),
        existsOnTarget: live ? { state: live.state, standby: live.standby, sameDatabase: !!db.family_guid && live.familyGuid === db.family_guid } : null,
        standbyPath,
        dataPath: target.default_data_path,
        logPath: target.default_log_path,
    };
}

/**
 * Validates and starts a seed. Resolves once the operation exists; `done`
 * settles when it has finished.
 */
export async function startSeed(
    databaseId,
    { serverId, source = 'auto', restoreMode = 'norecovery', overwrite = false, confirm = null, reseed = false, safetyBackup = false, parentId = null, actor = null },
) {
    if (!SOURCES.includes(source)) throw fail(400, `source must be one of ${SOURCES.join(', ')}`);
    if (!RESTORE_MODES.includes(restoreMode)) throw fail(400, `restore_mode must be one of ${RESTORE_MODES.join(', ')}`);
    const pf = await seedPreflight(databaseId, serverId, { reseed });
    const { db, target } = pf;
    if (reseed) {
        // A reseed always replaces whatever is on the target; the typed name is the confirmation.
        if (confirm !== db.name) throw fail(400, `Type ${db.name} to confirm that the copy on ${target.name} will be replaced`);
        overwrite = true;
    }
    if (!pf.compat.ok) throw fail(409, pf.compat.reason);
    if (restoreMode === 'standby') {
        if (!pf.compat.standby) throw fail(409, `A read-only copy (STANDBY) needs the same SQL Server version on both servers. ${pf.compat.reason}`);
        if (!pf.standbyPath) throw fail(409, `A read-only copy needs a folder for its undo file on ${target.name}: set "Folder for undo files of read-only copies" on the server`);
    }
    if (pf.existsOnTarget) {
        if (!overwrite) {
            throw fail(409, `${db.name} already exists on ${target.name}. Tick "Overwrite the existing database" and type the database name to replace it.`, {
                code: 'exists',
            });
        }
        if (confirm !== db.name) throw fail(400, `Type ${db.name} to confirm that the copy on ${target.name} will be overwritten`);
    }

    const release = tryAcquire(db.id, `restore:${target.id}`);
    if (!release) throw new BusyError(db.id, `seed on ${target.name}`, holders(db.id));
    try {
        const params = {
            targetServerId: target.id,
            source,
            restoreMode,
            overwrite: !!pf.existsOnTarget,
            reseed: !!reseed,
            safetyBackup: !!(reseed && safetyBackup),
            previousRole: pf.replica?.role ?? null,
        };
        databases.addSecondary({ databaseId: db.id, serverId: target.id, restoreMode });
        const stepDefs = seedSteps({ db, target, params });
        const operation = createOperation({ type: reseed ? 'reseed' : 'seed', databaseId: db.id, serverId: target.id, parentId, params, stepDefs, createdBy: actor });
        events.add(
            reseed ? 'warn' : 'info',
            'seed',
            `${reseed ? 'Reseeding' : 'Seeding'} ${db.name} on ${target.name} from ${SOURCE_TEXT[source]}${params.overwrite ? ', replacing the existing copy' : ''}${params.safetyBackup ? ' after a safety backup of it' : ''}`,
            { databaseId: db.id, serverId: target.id, operationId: operation.id, errorLog: [target.id] },
        );
        publish('replica.changed', { databaseId: db.id, serverId: target.id });
        return { operation, done: execute(operation.id, stepDefs, release, db, target) };
    } catch (err) {
        release();
        throw err;
    }
}

/** Re-runs a failed or interrupted seed from its first unfinished step. */
export async function resumeSeed(op, { actor = null } = {}) {
    const db = databases.get(op.database_id);
    const target = serversRepo.get(op.params.targetServerId);
    if (!db || db.status !== 'managed' || !target) throw fail(409, 'The database or the target server no longer exists');
    const rep = databases.replica(db.id, target.id);
    if (!rep || rep.role !== 'secondary' || rep.chain_state !== 'seeding') {
        throw fail(409, `${target.name} is no longer being set up as a secondary of ${db.name}; use Add secondary again instead`);
    }
    const release = tryAcquire(db.id, `restore:${target.id}`);
    if (!release) throw new BusyError(db.id, `seed on ${target.name}`, holders(db.id));
    databases.updateReplica(db.id, target.id, { chain_reason: null });
    events.add('info', 'seed', `Resuming adding ${target.name} as a secondary of ${db.name} (operation #${op.id})`, { databaseId: db.id, serverId: target.id, operationId: op.id, actor });
    const stepDefs = seedSteps({ db, target, params: op.params });
    return { operation: op, done: execute(op.id, stepDefs, release, db, target) };
}

function execute(opId, stepDefs, release, db, target) {
    let ok = false;
    return runOperation(opId, stepDefs)
        .then((op) => {
            ok = op.status === 'succeeded';
            if (ok) {
                events.add('info', 'seed', `${target.name} now has a full copy of ${db.name}; from here on it receives the log backups`, { databaseId: db.id, serverId: target.id, operationId: op.id });
            } else {
                databases.updateReplica(db.id, target.id, { chain_reason: `Seed operation #${op.id} ${op.status}: ${op.error}` });
            }
            publish('replica.changed', { databaseId: db.id, serverId: target.id });
            return op;
        })
        .finally(() => {
            release();
            if (ok) nudge(db.id, target.id, { force: true });
        });
}

/** Step definitions; rebuilt from the persisted params when resuming. */
export function seedSteps({ db, target, params }) {
    const fileOf = (id) => {
        const f = id ? backups.get(id) : null;
        if (id && !f) throw new Error(`Backup file #${id} is no longer in the catalog`);
        return f;
    };
    const liveState = () => inspect.dbRestoreState(target.id, db.name);

    const steps = [
        {
            name: 'base',
            label: { auto: 'Choose the backup to start from', new_full: 'Take a FULL backup on the primary', new_diff: 'Take a DIFF backup on the primary', latest: 'Use the newest FULL (and DIFF) backup' }[params.source],
            check: (ctx) => {
                if (ctx.state.fullFileId) return `Using FULL #${ctx.state.fullFileId}${ctx.state.diffFileId ? ` and DIFF #${ctx.state.diffFileId}` : ''}`;
                // Crash while the child backup ran: reuse it if it completed (startup reconcile settles it).
                const child = ctx.state.backupOpId ? opsRepo.get(ctx.state.backupOpId) : null;
                const taken = child?.status === 'succeeded' && child.ctx.fileId ? baseOf(backups.get(child.ctx.fileId)) : null;
                if (!taken) return false;
                ctx.save(taken.ids);
                return `Using ${taken.text} from backup operation #${child.id}`;
            },
            run: (ctx) => {
                if (params.source === 'auto') return chooseBase(ctx, db, target);
                return params.source === 'latest' ? pickLatest(ctx, db) : takeBase(ctx, db, params.source === 'new_diff' ? 'DIFF' : 'FULL');
            },
        },
        {
            name: 'prepare',
            label: `Prepare ${target.name}`,
            run: async (ctx) => {
                const full = fileOf(ctx.state.fullFileId);
                if ((await confirmOnDisk(full, { prefer: target.id })) === false) throw new Error(`Backup file ${full.rel_path} is missing from the backup volume`);
                const live = await liveState();
                let note = '';
                if (live) {
                    if (!params.overwrite) {
                        throw new Error(`Database ${db.name} now exists on ${target.name} (${live.state}); it did not when this started. Use Add secondary again and confirm the overwrite.`);
                    }
                    if (live.state === 'ONLINE') {
                        await P.run(target.id, P.setState({ db: db.name, state: 'OFFLINE' }), { timeoutMs: 120_000 });
                        note = `Took the existing ${db.name} on ${target.name} offline. `;
                    }
                }
                const t = serversRepo.get(target.id); // fresh default paths from the latest health check
                const list = await inspect.fileList(target.id, translatePath(full.rel_path, t, pathOpts('rel', 'sql')));
                const moves = buildMoves(list, { defaultDataPath: t.default_data_path, defaultLogPath: t.default_log_path, dbName: db.name });
                ctx.save({ moves, replace: !!live });
                return `${note}${moves.map((m) => `${m.from} → ${m.to}`).join('; ')}`;
            },
        },
        {
            name: 'restore_full',
            label: `Restore the FULL on ${target.name}`,
            check: async (ctx) => {
                const full = fileOf(ctx.state.fullFileId);
                const live = await liveState();
                if (live?.restoring && live.lastRestoreUuid === full.backup_set_uuid) return `Already restored on ${target.name}`;
                return false;
            },
            run: async (ctx) => {
                const full = fileOf(ctx.state.fullFileId);
                if ((await confirmOnDisk(full, { prefer: target.id })) === false) throw new Error(`Backup file ${full.rel_path} is missing from the backup volume`);
                await restoreFile({
                    db,
                    server: target,
                    file: full,
                    operationId: ctx.op.id,
                    moves: ctx.state.moves,
                    replace: !!ctx.state.replace,
                    onInfo: (m) => ctx.progress(m),
                    onWait: (t) => ctx.progress(t),
                });
                return recordPosition(db, target, full);
            },
        },
        {
            name: 'restore_diff',
            label: `Restore the DIFF on ${target.name}`,
            check: async (ctx) => {
                if (!ctx.state.diffFileId) return 'No DIFF to restore';
                const diff = fileOf(ctx.state.diffFileId);
                const live = await liveState();
                if (live?.restoring && live.lastRestoreUuid === diff.backup_set_uuid) return `Already restored on ${target.name}`;
                return false;
            },
            run: async (ctx) => {
                const diff = fileOf(ctx.state.diffFileId);
                if ((await confirmOnDisk(diff, { prefer: target.id })) === false) throw new Error(`Backup file ${diff.rel_path} is missing from the backup volume`);
                await restoreFile({ db, server: target, file: diff, operationId: ctx.op.id, onInfo: (m) => ctx.progress(m), onWait: (t) => ctx.progress(t) });
                return recordPosition(db, target, diff);
            },
        },
        {
            name: 'hand_over',
            label: 'Start receiving log backups',
            check: () => (databases.replica(db.id, target.id)?.chain_state === 'ok' ? 'Already shipping' : false),
            run: async () => {
                const rep = databases.replica(db.id, target.id);
                if (!rep || rep.role !== 'secondary') throw new Error(`${target.name} is no longer a secondary of ${db.name}`);
                const live = await liveState();
                const problem = checkLive(db, target, live);
                if (problem) throw new Error(problem.reseed || problem.retry);
                databases.updateReplica(db.id, target.id, {
                    chain_state: 'ok',
                    chain_reason: null,
                    position_lsn: live.position,
                    position_fork_guid: live.forkGuid,
                });
                return `${target.name} is ready; Mostly-On restores the log backups there from now on`;
            },
        },
    ];
    return params.reseed ? [safetyBackupStep({ db, target, params }), ...steps] : steps;
}

// SQL Server recovers a database when it starts, and whenever it reopens one that
// closed itself (AUTO_CLOSE, the default on Express). The safety backup waits that out.
export const RECOVERY_WAIT_MS = 5 * 60_000;
const RECOVERY_POLL_MS = 2000;

/**
 * readState() (a dbRestoreState) once SQL Server has finished recovering the
 * database, or when waitMs has passed. onWait is called once if it has to wait.
 */
export async function waitForRecovery(readState, { waitMs = RECOVERY_WAIT_MS, pollMs = RECOVERY_POLL_MS, onWait = () => {} } = {}) {
    let live = await readState();
    if (live?.state !== 'RECOVERING') return live;
    onWait();
    const deadline = Date.now() + waitMs;
    while (live?.state === 'RECOVERING' && Date.now() < deadline) {
        await sleep(pollMs);
        live = await readState();
    }
    return live;
}

/**
 * Why no safety backup can be taken of a copy in this state, or null. The step
 * then stops, before anything is replaced: the person asked for the backup, so
 * Reinitialize never goes on without it (it may hold the only copy of some
 * transactions). Still RECOVERING after the wait, SUSPECT, RECOVERY_PENDING,
 * EMERGENCY ... An OFFLINE copy is brought online for the backup.
 */
export function safetyBackupBlocker(live, dbName, serverName) {
    if (['ONLINE', 'OFFLINE'].includes(live.state)) return null;
    const waited = live.state === 'RECOVERING' ? ` after ${Math.round(RECOVERY_WAIT_MS / 60_000)} minutes of waiting for SQL Server to recover it` : '';
    return `${dbName} is ${live.state} on ${serverName}${waited}, so the safety backup cannot be taken`;
}

/**
 * Reseed of a diverged copy (D9): a COPY_ONLY backup of it goes to
 * <root>/<db>/DIVERGED/ before it is replaced. Retention never deletes these
 * files and the chain logic ignores them; they may hold the only copy of
 * transactions that never reached the new primary.
 */
function safetyBackupStep({ db, target, params }) {
    const sqlPathOf = (relPath) => translatePath(relPath, target, pathOpts('rel', 'sql'));
    return {
        name: 'safety_backup',
        label: `Safety backup of the current copy on ${target.name}`,
        guidance: 'Nothing has been replaced yet. Resume to try again, or start Reinitialize again without the safety backup.',
        check: async (ctx) => {
            if (!params.safetyBackup) return 'Not requested';
            if (ctx.state.safetyFileId) return `Safety backup #${ctx.state.safetyFileId} already taken`;
            if (!ctx.state.safetyRelPath) return false;
            const bs = await inspect.backupsetByPath(target.id, db.name, sqlPathOf(ctx.state.safetyRelPath));
            if (!bs) return false;
            const file = backups.byRelPath(ctx.state.safetyRelPath) || recordBackupFile({ db, server: target, bs, relPath: ctx.state.safetyRelPath, operationId: ctx.op.id, type: 'DIVERGED' });
            ctx.save({ safetyFileId: file.id });
            return `The safety backup was taken before the interruption; recorded as #${file.id}`;
        },
        run: async (ctx) => {
            const live = await waitForRecovery(() => inspect.dbRestoreState(target.id, db.name), {
                onWait: () => ctx.progress(`${db.name} is RECOVERING on ${target.name}: waiting for SQL Server to finish recovering it`),
            });
            if (!live) return `Nothing to back up: ${db.name} does not exist on ${target.name}`;
            if (live.restoring) {
                return `Skipped: the copy on ${target.name} was still receiving logs, so it cannot be backed up, and it holds nothing the primary does not have.`;
            }
            const blocker = safetyBackupBlocker(live, db.name, target.name);
            if (blocker) throw new Error(blocker);
            let note = '';
            if (live.state === 'OFFLINE') {
                await P.run(target.id, P.setState({ db: db.name, state: 'ONLINE_RESTRICTED' }), { timeoutMs: 300_000 });
                note = ' (brought ONLINE in RESTRICTED_USER mode for the backup)';
            }
            await ensureDir(target, backupRelDir(db.name, 'DIVERGED'));
            const relPath = await uniqueRelPath(db, 'DIVERGED', target);
            ctx.save({ safetyRelPath: relPath });
            const safety = (continueAfterError) =>
                P.takeBackup({
                    db: db.name,
                    type: 'FULL',
                    path: sqlPathOf(relPath),
                    name: 'Mostly-On diverged copy',
                    description: `mostly-on op:${ctx.op.id} diverged`,
                    copyOnly: true,
                    continueAfterError,
                });
            try {
                await P.run(target.id, safety(false), { timeoutMs: 0, onInfo: (m) => ctx.progress(m), onWait: (t) => ctx.progress(t) });
            } catch (err) {
                if (!err.number || err.setupProblem) throw err;
                ctx.progress(`Backup failed (${sqlErrorText(err)}); retrying and skipping damaged pages (CONTINUE_AFTER_ERROR)`);
                await P.run(target.id, safety(true), { timeoutMs: 0, onInfo: (m) => ctx.progress(m), onWait: (t) => ctx.progress(t) });
            }
            const bs = await inspect.backupsetByPath(target.id, db.name, sqlPathOf(relPath));
            if (!bs) throw new Error(`SQL Server on ${target.name} has no record of the safety backup to ${relPath}`);
            const file = recordBackupFile({ db, server: target, bs, relPath, operationId: ctx.op.id, type: 'DIVERGED' });
            ctx.save({ safetyFileId: file.id });
            return `#${file.id} ${relPath}${note}`;
        },
    };
}

async function recordPosition(db, target, file) {
    const live = await inspect.dbRestoreState(target.id, db.name);
    databases.updateReplica(db.id, target.id, {
        position_lsn: live?.position ?? null,
        position_fork_guid: live?.forkGuid ?? null,
        last_restored_file_id: file.id,
        last_restored_at: nowIso(),
    });
    publish('replica.changed', { databaseId: db.id, serverId: target.id });
    return `${file.rel_path} restored`;
}

/** What to restore for a FULL or DIFF just taken: { ids, text }, or null for a DIFF whose FULL is not there. */
function baseOf(file) {
    if (file?.type === 'FULL') return { ids: { fullFileId: file.id, diffFileId: null }, text: `FULL #${file.id} ${file.rel_path}` };
    const full = file?.type === 'DIFF' && file.differential_base_guid ? backups.byUuid(file.differential_base_guid) : null;
    if (full?.file_status !== 'present' || full.database_id !== file.database_id) return null;
    return { ids: { fullFileId: full.id, diffFileId: file.id }, text: `DIFF #${file.id} ${file.rel_path}, on FULL #${full.id} ${full.rel_path}` };
}

/**
 * Source "auto": the backups already taken if restoring them is quick, else a new DIFF or FULL.
 * Every file it relies on is looked for first, so a missing one leads to a new FULL, not to a failure.
 */
async function chooseBase(ctx, db, target) {
    await refreshFileStatus(filesOf(db).filter((f) => f.type === 'FULL' || f.type === 'DIFF'));
    await refreshFileStatus(planSource(db, target.id).logs);
    let plan = planSource(db, target.id);
    if (plan.source === 'latest' && (await unknownLogBackup(db, target))) {
        plan = { ...plan, source: 'new_full', reason: 'unusable', problem: 'A log backup was taken that Mostly-On does not have (by another tool?).' };
    }
    const logs = `${plan.logs.length} log backup${plan.logs.length === 1 ? '' : 's'} (${formatBytes(plan.logBytes)})`;
    if (plan.source === 'latest') {
        ctx.save({ fullFileId: plan.full.id, diffFileId: plan.diff?.id ?? null });
        return `No new backup needed: FULL #${plan.full.id} ${plan.full.rel_path}${plan.diff ? `, DIFF #${plan.diff.id} ${plan.diff.rel_path}` : ''}, then ${logs}`;
    }
    const why = {
        many_logs: `A new DIFF is quicker than restoring ${logs}`,
        large_diff: `A new FULL, because much of the database has changed since the last one`,
        no_full: 'A new FULL, because there is none to start from',
        unusable: `A new FULL, because the backups already taken cannot be used. ${plan.problem}`,
    }[plan.reason];
    ctx.progress(why);
    return `${why}. ${await takeBase(ctx, db, plan.source === 'new_diff' ? 'DIFF' : 'FULL')}`;
}

/**
 * True if the primary's log has been backed up further than the newest log backup in the catalog:
 * the copy could never get past that. A log backup being recorded right now looks the same, so it looks twice.
 */
async function unknownLogBackup(db, target) {
    const ahead = async () => {
        const primary = databases.primaryOf(db.id);
        const state = primary && (await inspect.dbBackupStateStarted(primary.server_id, db.name));
        const { full, diff, logs } = planSource(db, target.id);
        const end = (logs.at(-1) ?? diff ?? full)?.last_lsn;
        return !!state?.lastLogBackupLsn && !!end && L.gt(state.lastLogBackupLsn, end);
    };
    if (!(await ahead())) return false;
    for (let i = 0; i < 60 && holders(db.id).includes('log'); i++) await sleep(5000);
    await sleep(2000);
    return ahead();
}

/** Takes a FULL or DIFF on the primary. A DIFF that cannot be used (its FULL is gone, or not Mostly-On's) becomes a FULL. */
async function takeBase(ctx, db, type) {
    const deadline = Date.now() + WAIT_FOR_BACKUP_MS;
    for (;;) {
        let started;
        try {
            started = await startBackup(db.id, type, { trigger: 'seed', parentId: ctx.op.id });
        } catch (err) {
            if (err instanceof BusyError && Date.now() < deadline) {
                ctx.progress('Waiting for a running FULL or DIFF backup to finish');
                await sleep(5000);
                continue;
            }
            throw err;
        }
        ctx.save({ backupOpId: started.operation.id });
        ctx.progress(`${started.type} backup running (operation #${started.operation.id})`);
        const { operation, file } = await started.done;
        if (operation.status !== 'succeeded' || !file) throw new Error(`The ${started.type} backup (operation #${operation.id}) failed: ${operation.error}`);
        const taken = baseOf(file);
        if (!taken) {
            type = 'FULL'; // no loop: a FULL is always a base
            continue;
        }
        ctx.save(taken.ids);
        return taken.text;
    }
}

async function pickLatest(ctx, db) {
    // Refresh file_status of the candidate bases first, so a FULL deleted by hand is not picked.
    await refreshFileStatus(filesOf(db).filter((f) => f.type === 'FULL' || f.type === 'DIFF'));
    const files = filesOf(db);
    const lineage = forks.lineage(db.id);
    const base = newestBaseOnLineage(files, lineage);
    if (!base) throw new Error(`There is no FULL backup of ${db.name} on the backup share. Choose "A new FULL backup, taken now" instead.`);
    const gap = chainGap(files, base.position, lineage);
    if (gap) throw new Error(`Some log backups after ${base.diff ? base.diff.rel_path : base.full.rel_path} are missing: ${gap} Choose "A new FULL backup, taken now" instead.`);
    ctx.save({ fullFileId: base.full.id, diffFileId: base.diff?.id ?? null });
    return `FULL #${base.full.id} ${base.full.rel_path}${base.diff ? `, DIFF #${base.diff.id} ${base.diff.rel_path}` : ''}`;
}
