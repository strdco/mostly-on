// Jobs: a T-SQL batch run on the primary of a managed database, on a schedule
// or by hand (engine/jobs.js runs them). Whether a run is going right now is
// kept in memory by the engine; last_status 'running' only marks a run that a
// restart cut off.
import { getDb, nowIso } from '../db.js';

const COLS = `j.id, j.name, j.database_id, j.sql_text, j.alert_on_failure, j.kind, j.enabled, j.interval_minutes, j.at_time, j.weekday,
    j.next_run_at, j.last_run_at, j.last_status, j.last_error, j.last_operation_id, j.created_at, j.created_by, j.updated_at`;

const shape = (r) => r && { ...r, alert_on_failure: !!r.alert_on_failure, enabled: !!r.enabled };

export function list() {
    return getDb().prepare(`SELECT ${COLS} FROM jobs AS j ORDER BY j.name`).all().map(shape);
}

export function get(id) {
    return shape(getDb().prepare(`SELECT ${COLS} FROM jobs AS j WHERE j.id=?`).get(id));
}

/** The job called `name` (any case), or undefined. */
export function findByName(name) {
    return shape(getDb().prepare(`SELECT ${COLS} FROM jobs AS j WHERE j.name=?`).get(name));
}

const SETTABLE = ['name', 'database_id', 'sql_text', 'alert_on_failure', 'kind', 'enabled', 'interval_minutes', 'at_time', 'weekday', 'next_run_at'];
const bound = (v) => Object.fromEntries(SETTABLE.map((k) => [k, typeof v[k] === 'boolean' ? (v[k] ? 1 : 0) : (v[k] ?? null)]));

/** v: every column in SETTABLE (next_run_at: computed by the caller). */
export function create(v, { createdBy = null } = {}) {
    const now = nowIso();
    const info = getDb()
        .prepare(
            `INSERT INTO jobs (${SETTABLE.join(', ')}, created_at, created_by, updated_at)
             VALUES (${SETTABLE.map((k) => `@${k}`).join(', ')}, @now, @createdBy, @now)`,
        )
        .run({ ...bound(v), now, createdBy });
    return get(Number(info.lastInsertRowid));
}

export function update(id, v) {
    getDb()
        .prepare(`UPDATE jobs SET ${SETTABLE.map((k) => `${k}=@${k}`).join(', ')}, updated_at=@now WHERE id=@id`)
        .run({ ...bound(v), now: nowIso(), id });
    return get(id);
}

export function remove(id) {
    return getDb().prepare('DELETE FROM jobs WHERE id=?').run(id).changes > 0;
}

/** Jobs on a schedule that is on, of a managed database, that are due at `now` (or have no next run yet). */
export function due(now) {
    return getDb()
        .prepare(
            `SELECT ${COLS} FROM jobs AS j JOIN databases AS d ON d.id=j.database_id
             WHERE j.enabled=1 AND j.kind!='none' AND d.status='managed' AND (j.next_run_at IS NULL OR j.next_run_at<=?)
             ORDER BY j.next_run_at`,
        )
        .all(now.toISOString())
        .map(shape);
}

export function setNextRun(id, nextRunAt) {
    getDb().prepare('UPDATE jobs SET next_run_at=? WHERE id=?').run(nextRunAt, id);
}

export function recordStart(id, { ranAt, operationId }) {
    getDb()
        .prepare("UPDATE jobs SET last_run_at=?, last_status='running', last_error=NULL, last_operation_id=? WHERE id=?")
        .run(ranAt, operationId, id);
}

/** status: 'ok' | 'failed' | 'stopped'. */
export function recordFinish(id, { status, error = null }) {
    getDb().prepare('UPDATE jobs SET last_status=?, last_error=? WHERE id=?').run(status, error, id);
}

/** Runs a restart cut off: they end 'failed'. Returns the jobs it changed. */
export function failInterruptedRuns(error) {
    return getDb()
        .prepare(`UPDATE jobs SET last_status='failed', last_error=? WHERE last_status='running' RETURNING id`)
        .pluck()
        .all(error)
        .map(get);
}
