// A test restore: the newest backups of a managed database (newest FULL, its
// newest DIFF, then every log backup after it) restored as a temporary copy
// on another server, timed, optionally checked with DBCC CHECKDB, then
// dropped. Scheduling, and never two at a time on one server: engine/test-restores.js.
//
// Steps: validate, plan, prepare, restore (NORECOVERY), recover (online, owned
// by mostly_on_test_owner), checkdb (when asked for), drop.
// restore_seconds counts the RESTORE statements and the recovery only: not
// the wait for a free connection, and not CHECKDB.
//
// Not resumable: a run that fails or is cut off is over. Its copy is dropped
// right away, or else by the scheduler's cleanup, and the next run starts over.
import * as databases from '../../store/repos/databases.js';
import * as serversRepo from '../../store/repos/servers.js';
import * as forks from '../../store/repos/forks.js';
import * as events from '../../store/repos/events.js';
import * as testRestores from '../../store/repos/test-restores.js';
import * as inspect from '../../sql/inspect.js';
import * as P from '../../sql/privileged.js';
import * as health from '../health.js';
import { createOperation, runOperation } from '../operations.js';
import { latestChain } from '../chain.js';
import { fileOnDisk, confirmOnDisk } from '../restore.js';
import { copyMoves, errorNumbers } from '../restore-plan.js';
import { translatePath } from '../../paths.js';
import { pathOpts } from '../context.js';
import { isBackupOnly, dbLabel } from '../backup-rules.js';
import { restoreCompatibility, majorOf } from '../../sqlversion.js';
import { formatDuration } from '../../notify/alert-state.js';
import { nowIso } from '../../store/db.js';
import { publish } from '../../bus.js';
import { restoreChain, familyFiles, planFiles } from './pitr.js';
import { errText } from './shared.js';

export const COPY_SUFFIX = '_restore_test';
const DROP_TIMEOUT_MS = 10 * 60_000;
const SUMMARY_LINES = 5;

/**
 * The copy's name: Sales_restore_test, or master_sql1_restore_test for a
 * backups-only database (every server has its own master).
 */
export function copyNameFor(db) {
    const base = isBackupOnly(db) ? `${db.name}_${db.backup_only_server_name ?? db.backup_only_server_id}` : db.name;
    return `${base.replace(/[\x00-\x1f[\]'"\\/]/g, '_').slice(0, 100)}${COPY_SUFFIX}`;
}

/**
 * CHECKDB is not offered for master: on a copy of master it reports catalog
 * and allocation errors that only make sense in the real master.
 */
export function checkdbOffered(db) {
    return String(db?.name ?? '').toLowerCase() !== 'master';
}

/** A small database restores in under a second, which is not "0s". */
const took = (seconds) => (seconds < 1 ? 'under 1s' : formatDuration(seconds));

const majorOfServer = (id) => health.getHealth(id)?.info?.majorVersion ?? majorOf(serversRepo.get(id)?.product_version);

/**
 * DBCC CHECKDB ... WITH TABLERESULTS rows: errors have Level 16 or more; the
 * 8989 row sums them up ("CHECKDB found 1 allocation errors and 15 consistency
 * errors in database ..."). Returns { errors, summary } (summary null if clean).
 */
export function parseCheckdb(rows) {
    const found = rows.filter((r) => Number(r.Level) >= 16);
    const total = rows.find((r) => Number(r.Error) === 8989);
    let errors = found.length;
    const m = total && /(\d+) allocation errors and (\d+) consistency errors/i.exec(total.MessageText ?? '');
    if (m) errors = Math.max(errors, Number(m[1]) + Number(m[2]));
    if (!errors) return { errors: 0, summary: null };
    const repair = ['repair_allow_data_loss', 'repair_rebuild', 'repair_fast'].find((level) => found.some((r) => r.RepairLevel === level));
    const lines = [
        total?.MessageText,
        ...found.slice(0, SUMMARY_LINES).map((r) => r.MessageText),
        found.length > SUMMARY_LINES ? `... and ${found.length - SUMMARY_LINES} more` : null,
        repair ? `Minimum repair level: ${repair}.` : null,
    ];
    return { errors, summary: lines.filter(Boolean).join('\n') };
}

function assertNotPrimary(db, target) {
    if (databases.primaryOf(db.id)?.server_id === target.id) {
        throw new Error(`${target.name} is the primary of ${db.name}, and test restores never run on the primary. Choose another server for them.`);
    }
}

/**
 * Drops a test copy if it is there. `ours`: Mostly-On's own records say it may
 * have left this copy, so a copy still RESTORING (cut off before the helpers
 * recorded it as a test copy) may be dropped too. Returns 'gone' or 'dropped'.
 */
export async function dropCopy({ serverId, copyName, ours = true }) {
    const live = await inspect.dbRestoreState(serverId, copyName);
    if (!live) return 'gone';
    try {
        await P.run(serverId, P.dropTestCopy({ db: copyName }), { timeoutMs: DROP_TIMEOUT_MS });
    } catch (err) {
        if (!errorNumbers(err).includes(50061) || !ours || !live.restoring || live.standby) throw err;
        await P.run(serverId, P.dropDatabase({ db: copyName }), { timeoutMs: DROP_TIMEOUT_MS });
    }
    return 'dropped';
}

/** "the newest FULL, a DIFF and 96 log backups" */
export function backupsText(run) {
    const items = ['the newest FULL', run.diff_file_id && 'a DIFF', run.log_count && `${run.log_count} log backup${run.log_count === 1 ? '' : 's'}`].filter(Boolean);
    return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0];
}

function steps({ db, target, params }) {
    const name = params.copyName;
    const where = `${name} on ${target.name}`;
    const runId = params.runId;
    const timedRun = async (ctx, call) => {
        let started = null;
        const r = await P.run(target.id, call, { timeoutMs: 0, onWait: (t) => ctx.progress(t), onStart: () => (started = Date.now()) });
        return { r, ms: started === null ? 0 : Date.now() - started };
    };
    return [
        {
            name: 'validate',
            label: `Check ${target.name}`,
            run: async () => {
                const t = serversRepo.get(target.id);
                if (!t || t.removed_at || !t.enabled) throw new Error(`${target.name} is disabled or removed`);
                if (!health.getHealth(target.id)?.ok) throw new Error(`${target.name} is unreachable`);
                P.assertReady(target.id);
                assertNotPrimary(db, target);
                const leftover = await inspect.dbRestoreState(target.id, name);
                if (!leftover) return `${target.name} is ready`;
                const ours = testRestores.leftBehind(target.id, name, { exceptRunId: runId });
                try {
                    await dropCopy({ serverId: target.id, copyName: name, ours });
                } catch (err) {
                    if (!errorNumbers(err).includes(50061)) throw err;
                    throw new Error(`A database named ${name} already exists on ${target.name}, and Mostly-On did not create it, so it leaves it alone. Rename or drop it, or test on another server.`);
                }
                testRestores.markCopiesDropped(target.id, name);
                return `Dropped ${name}, which an earlier test restore left on ${target.name}`;
            },
        },
        {
            name: 'plan',
            label: 'Choose the backups to restore',
            run: async (ctx) => {
                for (const f of familyFiles(db)) if (f.file_status !== 'deleted') fileOnDisk(f);
                const plan = latestChain({ files: familyFiles(db), lineage: forks.lineage(db.id) });
                if (plan.problem) throw new Error(plan.problem);
                const files = [plan.full, plan.diff, ...plan.logs].filter(Boolean);
                for (const f of files) {
                    if (!(await confirmOnDisk(f))) throw new Error(`Backup file ${f.rel_path} is missing from the backup share`);
                }
                const sources = [...new Set(files.map((f) => f.server_id))].map(majorOfServer).filter(Number.isInteger);
                if (sources.length) {
                    const compat = restoreCompatibility(Math.max(...sources), majorOfServer(target.id));
                    if (!compat.ok) throw new Error(`${compat.reason}. Choose a server with the same or a newer version of SQL Server.`);
                }
                ctx.save({ plan: { fullId: plan.full.id, diffId: plan.diff?.id ?? null, logIds: plan.logs.map((f) => f.id) }, planFileIds: files.map((f) => f.id) });
                const run = testRestores.updateRun(runId, {
                    full_file_id: plan.full.id,
                    diff_file_id: plan.diff?.id ?? null,
                    log_count: plan.logs.length,
                    restored_to: files.at(-1).backup_finish,
                });
                return `${backupsText(run)}, up to ${files.at(-1).rel_path}`;
            },
        },
        {
            name: 'prepare',
            label: `Choose file names for ${where}`,
            run: async (ctx) => {
                const { full } = planFiles(ctx);
                const t = serversRepo.get(target.id);
                const list = await inspect.fileList(target.id, translatePath(full.rel_path, t, pathOpts('rel', 'sql')));
                const moves = copyMoves(list, { defaultDataPath: t.default_data_path, defaultLogPath: t.default_log_path, newName: name });
                ctx.save({ moves });
                return moves.map((m) => `${m.from} → ${m.to}`).join('; ');
            },
        },
        {
            name: 'restore',
            label: `Restore ${where}`,
            run: async (ctx) => {
                let ms = 0;
                // From here on this run may leave a copy behind, which then has to be dropped.
                testRestores.updateRun(runId, { copy_dropped: false });
                try {
                    await restoreChain(ctx, {
                        key: 'copy',
                        server: target,
                        name,
                        files: planFiles(ctx),
                        at: null,
                        moves: ctx.state.moves,
                        mustNotExist: true,
                        testCopy: true,
                        onTimed: (d) => (ms += d),
                    });
                } catch (err) {
                    // A database of that name appeared since the check: not this run's to drop.
                    // RESTORE reports 3257 first, then 3119 and 3013: look at every number.
                    const numbers = errorNumbers(err);
                    if (numbers.includes(50003)) testRestores.updateRun(runId, { copy_dropped: true });
                    if (numbers.includes(3257)) {
                        throw Object.assign(new Error(`There is not enough free disk space on ${target.name} for a copy of ${db.name}. ${errText(err)}`), { number: 3257 });
                    }
                    throw err;
                }
                ctx.save({ restoreMs: ms });
                return `Restored in ${took(ms / 1000)}`;
            },
        },
        {
            name: 'recover',
            label: `Bring ${where} online`,
            run: async (ctx) => {
                const { ms } = await timedRun(ctx, P.recoverTestCopy({ db: name }));
                const total = (ctx.state.restoreMs ?? 0) + ms;
                ctx.save({ restoreMs: total });
                testRestores.updateRun(runId, { restore_seconds: total / 1000 });
                return `${name} is online; the restore took ${took(total / 1000)}`;
            },
        },
        ...(params.checkdb
            ? [
                  {
                      name: 'checkdb',
                      label: `Check ${name} for corruption (DBCC CHECKDB)`,
                      run: async (ctx) => {
                          if (databases.primaryOf(db.id)?.server_id === target.id) {
                              testRestores.updateRun(runId, { checkdb: 'stopped' });
                              return `Not checked: ${target.name} is the primary of ${db.name} now, and test restores never run on the primary`;
                          }
                          let result;
                          try {
                              result = await timedRun(ctx, P.checkIntegrity({ db: name }));
                          } catch (err) {
                              testRestores.updateRun(runId, { checkdb: 'failed', checkdb_summary: errText(err) });
                              return `CHECKDB could not complete: ${errText(err)}`;
                          }
                          const { errors, summary } = parseCheckdb(result.r.recordset ?? []);
                          testRestores.updateRun(runId, { checkdb: errors ? 'errors' : 'ok', checkdb_errors: errors, checkdb_seconds: result.ms / 1000, checkdb_summary: summary });
                          if (errors) throw new Error(`CHECKDB found ${errors} consistency error${errors === 1 ? '' : 's'}. ${summary}`);
                          return `No errors (took ${took(result.ms / 1000)})`;
                      },
                  },
              ]
            : []),
        {
            name: 'drop',
            label: `Drop ${where}`,
            run: async () => {
                await dropCopy({ serverId: target.id, copyName: name });
                testRestores.updateRun(runId, { copy_dropped: true });
                return `${name} dropped`;
            },
        },
    ];
}

/**
 * Starts a test restore of `databaseId` on `serverId`, as its schedule says
 * (CHECKDB or not). Resolves once the operation exists; `done` settles when it
 * has finished, with { operation, run }. Checks happen in the steps, so a run
 * that cannot even start still ends as a failed run with the reason.
 */
export function startTestRestore({ databaseId, serverId, trigger, actor = null }) {
    const db = databases.get(databaseId);
    const target = serversRepo.get(serverId);
    const checkdb = !!testRestores.getSchedule(databaseId)?.checkdb && checkdbOffered(db);
    const copyName = copyNameFor(db);
    const run = testRestores.createRun({ databaseId, serverId, trigger, copyName });
    const params = { runId: run.id, targetServerId: serverId, copyName, checkdb, trigger };
    const stepDefs = steps({ db, target, params });
    const operation = createOperation({ type: 'test_restore', databaseId, serverId, params, stepDefs, createdBy: actor });
    testRestores.updateRun(run.id, { operation_id: operation.id });
    publish('database.changed', { databaseId });
    return { operation, run, done: execute(operation.id, stepDefs, db, target, params) };
}

async function execute(opId, stepDefs, db, target, params) {
    const op = await runOperation(opId, stepDefs, { quiet: true });
    let run = testRestores.getRun(params.runId);
    if (op.status !== 'succeeded' && !run.copy_dropped) {
        try {
            await dropCopy({ serverId: target.id, copyName: params.copyName });
            run = testRestores.updateRun(run.id, { copy_dropped: true });
        } catch (err) {
            events.add('warn', 'test_restore', `Could not drop the test copy ${params.copyName} on ${target.name}: ${errText(err)}. Mostly-On tries again later.`, {
                databaseId: db.id,
                serverId: target.id,
                operationId: op.id,
            });
        }
    }
    const ok = op.status === 'succeeded';
    run = testRestores.updateRun(run.id, { status: ok ? 'succeeded' : 'failed', finished_at: nowIso(), error: ok ? null : op.error });
    report(db, target, run, op);
    publish('database.changed', { databaseId: db.id });
    return { operation: op, run };
}

function report(db, target, run, op) {
    const label = dbLabel(db);
    const meta = { databaseId: db.id, serverId: target.id, operationId: op.id };
    if (run.checkdb === 'errors') {
        events.add('error', 'test_restore', `CHECKDB found ${run.checkdb_errors} consistency error${run.checkdb_errors === 1 ? '' : 's'} in a test restore of ${label} (${backupsText(run)}) on ${target.name}: ${run.checkdb_summary}`, meta);
        return;
    }
    if (run.status !== 'succeeded') {
        events.add('error', 'test_restore', `The test restore of ${label} on ${target.name} failed: ${run.error}`, meta);
        return;
    }
    const checked = {
        ok: ` CHECKDB found no errors (took ${took(run.checkdb_seconds ?? 0)}).`,
        failed: ` CHECKDB could not complete: ${run.checkdb_summary}`,
        stopped: ` CHECKDB did not run: ${target.name} became the primary first.`,
    }[run.checkdb];
    events.add(run.checkdb === 'failed' ? 'warn' : 'info', 'test_restore', `Test restore of ${label} on ${target.name}: restored ${backupsText(run)} in ${took(run.restore_seconds ?? 0)}.${checked ?? ''}`, meta);
}
