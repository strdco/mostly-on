// Backup engine: FULL / DIFF / LOG backups on a database's current primary.
import * as share from '../share/index.js';
import * as databases from '../store/repos/databases.js';
import * as serversRepo from '../store/repos/servers.js';
import * as backups from '../store/repos/backups.js';
import * as events from '../store/repos/events.js';
import * as inspect from '../sql/inspect.js';
import * as P from '../sql/privileged.js';
import { sqlErrorText } from '../sql/pool.js';
import { backupRelPath, backupRelDir, translatePath } from '../paths.js';
import { pathOpts } from './context.js';
import { tryAcquire, BusyError, exclusiveWaiting } from './locks.js';
import { createOperation, runOperation } from './operations.js';
import { publish } from '../bus.js';
import { nowIso } from '../store/db.js';
import { log } from '../log.js';
import { isBackupOnly, backupTypeProblem } from './backup-rules.js';

export const BACKUP_TYPES = ['FULL', 'DIFF', 'LOG'];

function fail(status, message) {
    return Object.assign(new Error(message), { status, expose: true });
}

/** Creates the backup folder <folder>/<type> on the shared folder before `server` writes there. */
export async function ensureDir(server, relDir) {
    await share.ensureDir(server, relDir);
}

/** The server a backups-only database's folder is named after (null for a log-shipped database). */
export const folderServer = (db) => (isBackupOnly(db) ? db.backup_only_server_name : null);

export async function uniqueRelPath(db, type, server) {
    const now = new Date();
    for (let i = 1; i < 100; i++) {
        const rel = backupRelPath(db.name, type, now, server.name, i === 1 ? '' : `_${i}`, folderServer(db));
        if (backups.byRelPath(rel)) continue;
        if (!(await share.isFree(server, rel))) continue;
        return rel;
    }
    throw new Error('Could not find a free backup file name');
}

/**
 * Decides which backup to actually take. A LOG needs an established log chain
 * and a FULL in the catalog; a DIFF needs its base FULL in the catalog.
 * Otherwise a FULL is taken instead.
 */
export function effectiveType(requested, state, db) {
    if (requested === 'FULL') return { type: 'FULL', reason: null };
    const latestFull = backups.latestFull(db.id, state.familyGuid);
    if (!latestFull) return { type: 'FULL', reason: `no FULL backup of ${db.name} in the catalog` };
    if (requested === 'LOG') {
        if (!state.lastLogBackupLsn) return { type: 'FULL', reason: 'the database has no log backup chain yet' };
        return { type: 'LOG', reason: null };
    }
    // DIFF
    const base = state.differentialBaseGuid && backups.byUuid(state.differentialBaseGuid);
    if (!base || base.file_status !== 'present' || base.database_id !== db.id) {
        return { type: 'FULL', reason: 'a DIFF builds on the last FULL backup, and that one was not taken by Mostly-On' };
    }
    return { type: 'DIFF', reason: null };
}

/**
 * Validates and starts a backup. Resolves once the operation has been
 * created; `done` settles when the backup has finished (or failed).
 * pin: { name } pins the backup once it is recorded (FULL only): retention keeps it.
 * @returns {Promise<{operation:object, type:string, done:Promise<{operation:object, file:object|null}>}>}
 */
export async function startBackup(databaseId, requestedType, { trigger = 'manual', parentId = null, priority = false, actor = null, pin = null } = {}) {
    if (!BACKUP_TYPES.includes(requestedType)) throw fail(400, `Unknown backup type ${requestedType}`);
    if (pin && requestedType !== 'FULL') throw fail(400, 'Only FULL backups can be pinned');
    const db = databases.get(databaseId);
    if (!db || db.status !== 'managed') throw fail(404, 'Database is not managed');
    const primary = databases.primaryOf(db.id);
    if (!primary) throw fail(409, `Database ${db.name} has no primary`);
    const server = serversRepo.get(primary.server_id);
    if (!server.enabled) throw fail(409, `Primary server ${server.name} is disabled`);
    P.assertReady(server.id);

    let state;
    try {
        state = await inspect.dbBackupStateStarted(server.id, db.name);
    } catch (err) {
        throw fail(503, `Primary ${server.name} is unreachable: ${sqlErrorText(err)}`);
    }
    if (!state) throw fail(409, `Database ${db.name} does not exist on its primary ${server.name}`);
    if (state.state === 'RECOVERING') throw fail(409, `Database ${db.name} is still starting up (RECOVERING) on its primary ${server.name}`);
    if (state.state !== 'ONLINE') throw fail(409, `Database ${db.name} is ${state.state} on its primary ${server.name}`);
    if (db.family_guid && state.familyGuid && db.family_guid !== state.familyGuid) {
        throw fail(409, `Database ${db.name} on ${server.name} is not the managed database (family_guid ${state.familyGuid}, expected ${db.family_guid}). Was it dropped and recreated?`);
    }
    if (!db.family_guid && state.familyGuid) databases.setFamilyGuid(db.id, state.familyGuid);
    databases.noteOwner(db.id, state);
    // Before effectiveType(): it would turn a LOG of a database in SIMPLE recovery (no log chain) into a FULL.
    const problem = backupTypeProblem(db, state, requestedType, server.name);
    if (problem) throw Object.assign(fail(409, problem.message), problem.skip ? { notApplicable: true, skipStatus: problem.status } : {});

    const { type, reason } = effectiveType(requestedType, state, db);
    const release = tryAcquire(db.id, type.toLowerCase());
    if (!release) throw new BusyError(db.id, type.toLowerCase(), []);

    let operation;
    try {
        await ensureDir(server, backupRelDir(db.name, type, folderServer(db)));
        const relPath = await uniqueRelPath(db, type, server);
        const sqlPath = translatePath(relPath, server, pathOpts('rel', 'sql'));
        const stepDefs = backupSteps({ db, server, type, relPath, sqlPath, trigger, priority });
        operation = createOperation({
            type: 'backup',
            databaseId: db.id,
            serverId: server.id,
            parentId,
            // In the operation, so a restart during the backup does not lose the pin.
            params: { type, requestedType, trigger, reason, ...(pin ? { pin: { name: pin.name ?? null, by: actor } } : {}) },
            ctx: { relPath },
            stepDefs,
            createdBy: actor,
        });
        if (reason) {
            events.add('info', 'backup', `Taking a FULL backup of ${databases.label(db)} instead of ${requestedType}: ${reason}`, { databaseId: db.id, serverId: server.id, operationId: operation.id });
        }
        // The lock is held from here, so a page that reloads now shows the backup as running.
        publish('backup.started', { databaseId: db.id, serverId: server.id, type, operationId: operation.id });
        const done = runOperation(operation.id, stepDefs)
            .then((op) => {
                const file = op.ctx.fileId ? backups.get(op.ctx.fileId) : null;
                if (op.status === 'succeeded' && file) {
                    if (type !== 'LOG' || trigger !== 'schedule') {
                        events.add('info', 'backup', `${type} backup of ${db.name} on ${server.name} finished`, {
                            databaseId: db.id,
                            serverId: server.id,
                            operationId: op.id,
                            data: { file: file.rel_path, sizeBytes: file.size_bytes },
                        });
                    }
                    publish('backup.finished', { databaseId: db.id, serverId: server.id, type, fileId: file.id });
                } else {
                    publish('backup.failed', { databaseId: db.id, serverId: server.id, type, operationId: op.id, error: op.error });
                }
                return { operation: op, file };
            })
            .finally(release);
        return { operation, type, done };
    } catch (err) {
        release();
        throw err;
    }
}

/**
 * priority: part of a failover or rollback, so it never waits for a free
 * connection on the server. Scheduled and manual backups still waiting for one
 * give way when a failover or rollback needs the database (they have not
 * started; the schedule runs them again a minute later).
 */
function backupSteps({ db, server, type, relPath, sqlPath, trigger = 'manual', priority = false }) {
    const mayGiveWay = trigger === 'schedule' || trigger === 'manual';
    return [
        {
            name: 'backup',
            label: `${type} backup on ${server.name}`,
            // After a crash: the backup may have completed even though the step did not finish.
            check: async () => ((await inspect.backupsetByPath(server.id, db.name, sqlPath)) ? 'SQL Server already has this backup on record' : false),
            run: async (ctx) => {
                try {
                    await P.run(
                        server.id,
                        P.takeBackup({ db: db.name, type, path: sqlPath, name: `Mostly-On ${type}`, description: `mostly-on op:${ctx.op.id}` }),
                        {
                            timeoutMs: 0,
                            onInfo: (m) => ctx.progress(m),
                            onWait: (t) => ctx.progress(t),
                            priority,
                            abortWhen: mayGiveWay ? () => exclusiveWaiting(db.id) && `a failover or rollback of ${db.name} needed the database first` : null,
                        },
                    );
                } catch (err) {
                    if (err.gaveWay) {
                        // Nothing was backed up: not a failure to alert about (operations.failedBackups skips it).
                        ctx.save({ gaveWay: true });
                        events.add('info', 'backup', `The ${type} backup of ${db.name} did not start: ${err.message}. ${trigger === 'schedule' ? 'The schedule runs it again shortly.' : 'Start it again once that is done.'}`, {
                            databaseId: db.id,
                            serverId: server.id,
                            operationId: ctx.op.id,
                        });
                        err.quiet = true;
                    }
                    throw err;
                }
                return sqlPath;
            },
        },
        {
            name: 'catalog',
            label: 'Record the backup',
            check: async (ctx) => {
                const f = backups.byRelPath(relPath);
                if (!f) return false;
                ctx.save({ fileId: f.id });
                return `Already recorded as #${f.id}`;
            },
            run: async (ctx) => {
                const bs = await inspect.backupsetByPath(server.id, db.name, sqlPath);
                if (!bs) throw new Error(`Backup of ${db.name} to ${sqlPath} is not in msdb on ${server.name}`);
                const file = recordBackupFile({ db, server, bs, relPath, operationId: ctx.op.id, pin: ctx.op.params.pin });
                ctx.save({ fileId: file.id });
                return `#${file.id} ${relPath} (${file.size_bytes ?? '?'} bytes)`;
            },
        },
    ];
}

/**
 * Checks, without waiting for it, that the file a server just wrote is visible
 * where it will be needed: from the controller (SHARE_ACCESS=filesystem) or
 * from the database's other servers (sql). A wrong path mapping would silently
 * break shipping and retention. One error event per place that does not see it.
 */
const VISIBLE_RETRY_MS = 5_000;

/**
 * visibleFrom(), asked again once after a few seconds for those that did not
 * see the file: a network share (SMB/CIFS) can report a file another machine
 * has just written as missing for a moment (cached negative lookup).
 */
async function notVisibleAfterRetry(file, servers) {
    const first = await share.visibleFrom(file, servers);
    if (!first.some((r) => r.visible === false)) return [];
    await new Promise((resolve) => setTimeout(resolve, VISIBLE_RETRY_MS).unref?.());
    const again = await share.visibleFrom(file, servers.filter((s) => first.some((r) => r.serverId === s.id && r.visible === false)));
    return again.filter((r) => r.visible === false);
}

function checkVisible({ db, server, relPath, operationId }) {
    const others = databases
        .replicas(db.id)
        .map((r) => serversRepo.get(r.server_id))
        .filter((s) => s && s.id !== server.id && s.enabled && !s.removed_at);
    const file = { database_id: db.id, server_id: server.id, rel_path: relPath };
    notVisibleAfterRetry(file, others)
        .then((results) => {
            for (const r of results) {
                const message =
                    r.serverId == null
                        ? `The controller cannot see backup file ${r.path} written by ${server.name}. Check the backup path mapping of ${server.name}: its SQL path and the controller path must be the same shared volume.`
                        : `${r.name} cannot see backup file ${relPath} written by ${server.name}. Check the shared backup folder of both servers: their SQL paths must be the same shared folder, and ${r.name}'s service account must be able to read it.`;
                events.add('error', 'backup', message, { databaseId: db.id, serverId: r.serverId ?? server.id, operationId });
            }
        })
        .catch((err) => log.warn('Could not check that a new backup file is visible', { file: relPath, err }));
}

/**
 * Clears the "hidden" attribute that a new backup file can get on an SMB share
 * (share/filesystem.js), without waiting for it. A few seconds later, because
 * the SMB client may still have the file's earlier attributes cached.
 */
const UNHIDE_DELAY_MS = 5_000;

function unhideSoon({ server, relPath }) {
    setTimeout(() => share.unhide({ server_id: server.id, rel_path: relPath }), UNHIDE_DELAY_MS).unref?.();
}

/**
 * Inserts a backup set into the catalog (size as msdb recorded it) and, in the
 * background, checks that the file is visible where it will be needed and that
 * it is not left hidden on an SMB share.
 * pin: { name, by } of the backup operation, if it was asked to pin its backup.
 */
export function recordBackupFile({ db, server, bs, relPath, operationId = null, isTail = false, type = null, pin = null }) {
    const size = bs.size_bytes;
    checkVisible({ db, server, relPath, operationId });
    unhideSoon({ server, relPath });
    return backups.insert({
        database_id: db.id,
        server_id: server.id,
        type: type || bs.type,
        rel_path: relPath,
        first_lsn: bs.first_lsn,
        last_lsn: bs.last_lsn,
        checkpoint_lsn: bs.checkpoint_lsn,
        database_backup_lsn: bs.database_backup_lsn,
        differential_base_lsn: bs.differential_base_lsn,
        differential_base_guid: bs.differential_base_guid,
        family_guid: bs.family_guid,
        recovery_fork_guid: bs.recovery_fork_guid,
        first_recovery_fork_guid: bs.first_recovery_fork_guid,
        fork_point_lsn: bs.fork_point_lsn,
        backup_set_uuid: bs.backup_set_uuid,
        backup_start: bs.backup_start,
        backup_finish: bs.backup_finish,
        size_bytes: size,
        has_checksum: bs.has_checksum,
        is_copy_only: bs.is_copy_only,
        is_tail: isTail ? 1 : 0,
        operation_id: operationId,
        ...(pin ? { pinned_at: nowIso(), pinned_by: pin.by ?? null, pin_name: pin.name ?? null } : {}),
    });
}
