// Test restores (engine/test-restores.js): one schedule per database that has
// been set up, and one row per run. Whether a test is running or waiting for
// its turn right now is kept in memory by the engine.
import { getDb, nowIso } from '../db.js';
import * as settings from './settings.js';

const SCHEDULE_COLS = `ts.database_id, ts.enabled, ts.follows_default, ts.kind, ts.at_time, ts.weekday, ts.every_days, ts.start_date, ts.server_id,
    s.name AS server_name, ts.checkdb, ts.next_run_at, ts.updated_at`;

/** Whether the TEST default in Settings is switched on (a default stored without the switch is on). */
export const defaultOn = () => settings.get('schedule.default_test').enabled !== false;

/**
 * scheduled: whether it runs on its schedule: switched on, and with its own
 * schedule or following a default that is switched on.
 */
const shapeSchedule = (r) =>
    r && { ...r, enabled: !!r.enabled, follows_default: !!r.follows_default, checkdb: !!r.checkdb, scheduled: !!r.enabled && (!r.follows_default || defaultOn()) };

export function getSchedule(databaseId) {
    return shapeSchedule(
        getDb()
            .prepare(`SELECT ${SCHEDULE_COLS} FROM test_restore_schedules AS ts LEFT JOIN servers AS s ON s.id=ts.server_id WHERE ts.database_id=?`)
            .get(databaseId),
    );
}

const SETTABLE = ['enabled', 'follows_default', 'kind', 'at_time', 'weekday', 'every_days', 'start_date', 'server_id', 'checkdb', 'next_run_at'];

/** v: every column in SETTABLE (next_run_at: computed by the caller). */
export function setSchedule(databaseId, v) {
    const row = Object.fromEntries(SETTABLE.map((k) => [k, typeof v[k] === 'boolean' ? (v[k] ? 1 : 0) : (v[k] ?? null)]));
    getDb()
        .prepare(
            `INSERT INTO test_restore_schedules (database_id, ${SETTABLE.join(', ')}, updated_at)
             VALUES (@databaseId, ${SETTABLE.map((k) => `@${k}`).join(', ')}, @now)
             ON CONFLICT (database_id) DO UPDATE SET ${SETTABLE.map((k) => `${k}=excluded.${k}`).join(', ')}, updated_at=excluded.updated_at`,
        )
        .run({ ...row, databaseId, now: nowIso() });
    return getSchedule(databaseId);
}

/** Managing a database (again) starts with test restores off. */
export function deleteSchedule(databaseId) {
    getDb().prepare('DELETE FROM test_restore_schedules WHERE database_id=?').run(databaseId);
}

export function disable(databaseId) {
    getDb().prepare('UPDATE test_restore_schedules SET enabled=0, next_run_at=NULL, updated_at=? WHERE database_id=?').run(nowIso(), databaseId);
}

/** Scheduled tests of managed databases that are due at `now` (or have no next run yet), oldest first. */
export function due(now) {
    return getDb()
        .prepare(
            `SELECT ${SCHEDULE_COLS}
             FROM test_restore_schedules AS ts
             JOIN databases AS d ON d.id=ts.database_id
             LEFT JOIN servers AS s ON s.id=ts.server_id
             WHERE ts.enabled=1 AND (ts.follows_default=0 OR @default_on=1)
               AND d.status='managed' AND (ts.next_run_at IS NULL OR ts.next_run_at<=@now)
             ORDER BY ts.next_run_at, ts.database_id`,
        )
        .all({ now: now.toISOString(), default_on: defaultOn() ? 1 : 0 })
        .map(shapeSchedule);
}

export function setNextRun(databaseId, nextRunAt) {
    getDb().prepare('UPDATE test_restore_schedules SET next_run_at=? WHERE database_id=?').run(nextRunAt, databaseId);
}

/**
 * Brings the schedules that follow the TEST default in line with `d`
 * ({ kind, at_time, weekday, every_days, start_date, enabled }); `next(d)`:
 * the next run of a switched-on one. With the default switched off, followers
 * have no next run. Rows that already match keep their next run.
 * Returns the ids of the databases whose test restores are on and changed.
 */
export function applyDefault(d, next) {
    const v = { kind: d.kind, at_time: d.at_time, weekday: d.weekday ?? null, every_days: d.every_days ?? null, start_date: d.start_date ?? null };
    const on = d.enabled !== false ? 1 : 0;
    return getDb()
        .prepare(
            `UPDATE test_restore_schedules
             SET kind=@kind, at_time=@at_time, weekday=@weekday, every_days=@every_days, start_date=@start_date,
                 next_run_at=CASE WHEN enabled=1 AND @on=1 THEN @next END, updated_at=@now
             WHERE follows_default=1
               AND (kind IS NOT @kind OR at_time IS NOT @at_time OR weekday IS NOT @weekday OR every_days IS NOT @every_days OR start_date IS NOT @start_date
                    -- the default was switched on or off: a next run where there should be none, or none where there should be one
                    OR (enabled=1 AND (next_run_at IS NULL) = (@on=1)))
             RETURNING database_id, enabled`,
        )
        .all({ ...v, on, next: next(v), now: nowIso() })
        .filter((r) => r.enabled)
        .map((r) => r.database_id);
}

/**
 * Managed databases with test restores on: how many follow the default, and
 * which have their own schedule ({ follows: n, own: [{ id, name }] }, as for backups).
 */
export function defaultUse() {
    const out = { follows: 0, own: [] };
    const rows = getDb()
        .prepare(
            `SELECT ts.follows_default, d.id, d.name, bs.name AS server_name
             FROM test_restore_schedules AS ts
             JOIN databases AS d ON d.id=ts.database_id
             LEFT JOIN servers AS bs ON bs.id=d.backup_only_server_id
             WHERE ts.enabled=1 AND d.status='managed'
             ORDER BY d.name COLLATE NOCASE, bs.name`,
        )
        .all();
    for (const r of rows) {
        if (r.follows_default) out.follows++;
        else out.own.push({ id: r.id, name: r.server_name ? `${r.name} on ${r.server_name}` : r.name });
    }
    return out;
}

/**
 * After a failover onto the server that test restores run on, they move to
 * the former primary (they never run on the primary). Returns true if it moved.
 */
export function followFailover(databaseId, { newPrimaryId, oldPrimaryId }) {
    return (
        getDb()
            .prepare('UPDATE test_restore_schedules SET server_id=?, updated_at=? WHERE database_id=? AND server_id=?')
            .run(oldPrimaryId, nowIso(), databaseId, newPrimaryId).changes > 0
    );
}

/** A removed server: tests that ran on it are switched off. Returns the ids of the databases whose tests were on. */
export function disableForServer(serverId) {
    const on = getDb().prepare('SELECT database_id FROM test_restore_schedules WHERE server_id=? AND enabled=1').pluck().all(serverId);
    getDb().prepare('UPDATE test_restore_schedules SET enabled=0, server_id=NULL, next_run_at=NULL, updated_at=? WHERE server_id=?').run(nowIso(), serverId);
    return on;
}

// --- runs ------------------------------------------------------------------------

const RUN_COLS = `r.id, r.database_id, r.server_id, s.name AS server_name, r.operation_id, r.trigger, r.copy_name, r.status, r.started_at,
    r.finished_at, r.full_file_id, r.diff_file_id, r.log_count, r.restored_to, r.restore_seconds, r.checkdb, r.checkdb_errors,
    r.checkdb_seconds, r.checkdb_summary, r.error, r.copy_dropped`;
const RUN_FROM = 'FROM test_restores AS r LEFT JOIN servers AS s ON s.id=r.server_id';

const shapeRun = (r) => r && { ...r, copy_dropped: !!r.copy_dropped };

export function createRun({ databaseId, serverId, operationId = null, trigger, copyName }) {
    const info = getDb()
        .prepare(
            `INSERT INTO test_restores (database_id, server_id, operation_id, trigger, copy_name, status, started_at, copy_dropped)
             VALUES (?, ?, ?, ?, ?, 'running', ?, 1)`,
        )
        .run(databaseId, serverId, operationId, trigger, copyName, nowIso());
    return getRun(Number(info.lastInsertRowid));
}

const RUN_SETTABLE = new Set([
    'operation_id',
    'status',
    'finished_at',
    'full_file_id',
    'diff_file_id',
    'log_count',
    'restored_to',
    'restore_seconds',
    'checkdb',
    'checkdb_errors',
    'checkdb_seconds',
    'checkdb_summary',
    'error',
    'copy_dropped',
]);

export function updateRun(id, patch) {
    const keys = Object.keys(patch).filter((k) => RUN_SETTABLE.has(k));
    if (keys.length) {
        const row = Object.fromEntries(keys.map((k) => [k, typeof patch[k] === 'boolean' ? (patch[k] ? 1 : 0) : (patch[k] ?? null)]));
        getDb()
            .prepare(`UPDATE test_restores SET ${keys.map((k) => `${k}=@${k}`).join(', ')} WHERE id=@id`)
            .run({ ...row, id });
    }
    return getRun(id);
}

export function getRun(id) {
    return shapeRun(getDb().prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE r.id=?`).get(id));
}

export function runOfOperation(operationId) {
    return shapeRun(getDb().prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE r.operation_id=?`).get(operationId));
}

/** The newest run that ran to the end (succeeded or failed), for the Last TEST chip and alerts. */
export function latestFinished(databaseId) {
    return shapeRun(
        getDb()
            .prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE r.database_id=? AND r.status IN ('succeeded', 'failed') ORDER BY r.id DESC LIMIT 1`)
            .get(databaseId),
    );
}

export function list(databaseId, { limit = 50 } = {}) {
    return getDb()
        .prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE r.database_id=? ORDER BY r.id DESC LIMIT ?`)
        .all(databaseId, limit)
        .map(shapeRun);
}

/** Runs a restart cut off end 'interrupted'; their copies are dropped by the scheduler. Returns how many. */
export function markInterrupted(error) {
    return getDb()
        .prepare("UPDATE test_restores SET status='interrupted', finished_at=?, error=? WHERE status='running'")
        .run(nowIso(), error).changes;
}

/** Finished runs whose copy may still be on its server. */
export function pendingCleanup() {
    return getDb()
        .prepare(`SELECT ${RUN_COLS} ${RUN_FROM} WHERE r.copy_dropped=0 AND r.status!='running' ORDER BY r.id`)
        .all()
        .map(shapeRun);
}

/** Names of test copies that are, or may be, on the server: kept out of discovery. */
export function activeCopies(serverId) {
    return new Set(
        getDb()
            .prepare("SELECT DISTINCT r.copy_name FROM test_restores AS r WHERE r.server_id=? AND (r.status='running' OR r.copy_dropped=0)")
            .pluck()
            .all(serverId),
    );
}

/** Whether an earlier run (not exceptRunId) may have left its copy `copyName` on the server. */
export function leftBehind(serverId, copyName, { exceptRunId = null } = {}) {
    return !!getDb()
        .prepare('SELECT 1 FROM test_restores AS r WHERE r.server_id=? AND r.copy_name=? AND r.copy_dropped=0 AND r.id IS NOT ?')
        .get(serverId, copyName, exceptRunId);
}

/** The copy `copyName` is gone from the server: no finished run needs to drop it any more. */
export function markCopiesDropped(serverId, copyName) {
    getDb().prepare("UPDATE test_restores SET copy_dropped=1 WHERE server_id=? AND copy_name=? AND status!='running'").run(serverId, copyName);
}

/** Deletes runs that finished before `cutoff`, except each database's newest finished run. */
export function pruneRuns(cutoff) {
    return getDb()
        .prepare(
            `DELETE FROM test_restores
             WHERE finished_at<? AND copy_dropped=1
               AND id NOT IN (SELECT MAX(x.id) FROM test_restores AS x WHERE x.status IN ('succeeded', 'failed') GROUP BY x.database_id)`,
        )
        .run(cutoff).changes;
}
