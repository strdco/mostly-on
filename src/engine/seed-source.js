// Which backup a copy on another server starts from (ops/seed.js, source "auto").
//
// Every way begins with restoring a FULL of about the same size, so only the
// rest counts:
//   latest    the newest FULL (and DIFF) already taken: restore the DIFF and the log backups since
//   new_diff  take a DIFF and restore it: replaces all those log backups with one file
//   new_full  take a FULL
// The backups already taken cost the primary nothing, so they win when it is close.
import * as backups from '../store/repos/backups.js';
import * as restores from '../store/repos/restores.js';
import * as forks from '../store/repos/forks.js';
import { latestChain } from './chain.js';

// Restoring a log backup replays changes one by one, where a FULL is copied in bulk.
const LOG_BYTE_COST = 2;
// Less than this is no reason to put a new backup on the primary (and backup times are whole seconds).
const CLOSE_SECONDS = 30;
// A DIFF holds everything changed since its FULL, and is both taken and restored: from half a FULL on, a FULL is as quick.
const DIFF_TOO_LARGE = 0.5;
const DEFAULT_SECONDS_PER_LOG = 0.3;
const DEFAULT_BYTES_PER_SECOND = 100e6;

/** How long taking a FULL took, and how fast (bytes per second). */
function speedOf(full) {
    const size = full.size_bytes ?? 0;
    const took = (Date.parse(full.backup_finish) - Date.parse(full.backup_start)) / 1000;
    if (!(took >= 0)) return { seconds: size / DEFAULT_BYTES_PER_SECOND, rate: DEFAULT_BYTES_PER_SECOND };
    // Recorded in whole seconds, so a backup of a few seconds says little about the speed.
    return { seconds: took, rate: took < 5 ? Math.max(DEFAULT_BYTES_PER_SECOND, size / Math.max(took, 1)) : Math.max(1, size / took) };
}

/**
 * The quickest way (pure).
 *   files          catalog rows of the database; secondsPerLog: the time one small log backup takes to restore
 * Returns { source, reason, full, diff, logs, logBytes, restoreSeconds, fullSeconds }. reason:
 *   'quick' (latest), 'many_logs' (new_diff), 'large_diff', 'no_full' or 'unusable' (new_full; problem says why)
 */
export function chooseSource({ files, lineage = null, secondsPerLog = DEFAULT_SECONDS_PER_LOG }) {
    const chain = latestChain({ files, lineage });
    if (chain.problem) return { source: 'new_full', reason: files.some((f) => f.type === 'FULL' && f.file_status === 'present') ? 'unusable' : 'no_full', problem: chain.problem, full: null, diff: null, logs: [], logBytes: 0, restoreSeconds: null, fullSeconds: null };
    const { full, diff, logs } = chain;
    const { seconds: fullSeconds, rate } = speedOf(full);
    const logBytes = logs.reduce((sum, f) => sum + (f.size_bytes ?? 0), 0);
    const restoreSeconds = ((diff?.size_bytes ?? 0) + LOG_BYTE_COST * logBytes) / rate + logs.length * secondsPerLog;
    const plan = { full, diff, logs, logBytes, restoreSeconds, fullSeconds };
    if (restoreSeconds <= Math.max(fullSeconds, CLOSE_SECONDS)) return { source: 'latest', reason: 'quick', ...plan };
    if (diff && (diff.size_bytes ?? 0) > DIFF_TOO_LARGE * (full.size_bytes ?? 0)) return { source: 'new_full', reason: 'large_diff', ...plan };
    return { source: 'new_diff', reason: 'many_logs', ...plan };
}

/** Catalog rows of the database itself, not of an earlier one with its name. */
export const filesOf = (db) => backups.all(db.id).filter((f) => !db.family_guid || !f.family_guid || f.family_guid === db.family_guid);

/** chooseSource() for a copy on a server, from the catalog as it is now. */
export function planSource(db, targetId) {
    return chooseSource({ files: filesOf(db), lineage: forks.lineage(db.id), secondsPerLog: restores.secondsPerLog(targetId) ?? DEFAULT_SECONDS_PER_LOG });
}

/** A plan for the browser: what is known about the files, without the rows themselves. */
export function publicPlan(plan) {
    const file = (f) => f && { backup_finish: f.backup_finish, size_bytes: f.size_bytes };
    return { source: plan.source, reason: plan.reason, problem: plan.problem ?? null, full: file(plan.full), diff: file(plan.diff), logs: plan.logs.length, log_bytes: plan.logBytes };
}
