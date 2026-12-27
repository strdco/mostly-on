// History of restores onto secondaries (one row per RESTORE statement).
import { getDb, nowIso } from '../db.js';

const COLS = `r.id, r.backup_file_id, r.database_id, r.server_id, s.name AS server_name, r.started_at, r.finished_at,
    r.outcome, r.error, r.operation_id, b.type AS backup_type, b.rel_path, b.first_lsn, b.last_lsn, b.backup_finish`;

const FROM = 'FROM restores AS r JOIN servers AS s ON s.id=r.server_id JOIN backup_files AS b ON b.id=r.backup_file_id';

export function start({ backupFileId, databaseId, serverId, operationId = null }) {
    const info = getDb()
        .prepare(
            `INSERT INTO restores (backup_file_id, database_id, server_id, started_at, outcome, operation_id)
             VALUES (?, ?, ?, ?, 'running', ?)`,
        )
        .run(backupFileId, databaseId, serverId, nowIso(), operationId);
    return Number(info.lastInsertRowid);
}

export function finish(id, outcome, error = null) {
    getDb()
        .prepare('UPDATE restores SET outcome=?, error=?, finished_at=? WHERE id=?')
        .run(outcome, error ? String(error).slice(0, 2000) : null, nowIso(), id);
}

/** Forgets a restore that never started (SQL Server refused it because readers held the database). */
export function discard(id) {
    getDb().prepare("DELETE FROM restores WHERE id=? AND outcome='running'").run(id);
}

export function get(id) {
    return getDb().prepare(`SELECT ${COLS} ${FROM} WHERE r.id=?`).get(id);
}

/**
 * How long restoring one small log backup takes on a server (seconds; the average of the last
 * ones), from any server if it has restored too few, or null if there are none to go by.
 */
export function secondsPerLog(serverId) {
    const recent = getDb().prepare(`
        SELECT COUNT(*) AS n, AVG(s) AS seconds FROM (
            SELECT (julianday(r.finished_at) - julianday(r.started_at)) * 86400 AS s
            FROM restores AS r JOIN backup_files AS b ON b.id=r.backup_file_id
            WHERE r.id > (SELECT COALESCE(MAX(id), 0) - 20000 FROM restores)
              AND r.outcome='success' AND b.type='LOG' AND b.size_bytes < 1048576 AND (? IS NULL OR r.server_id=?)
            ORDER BY r.id DESC LIMIT 200)`);
    for (const id of [serverId, null]) {
        const { n, seconds } = recent.get(id, id);
        if (n >= 10) return seconds;
    }
    return null;
}

export function list({ databaseId, serverId, limit = 100 } = {}) {
    const where = ['r.database_id=?'];
    const args = [databaseId];
    if (serverId) {
        where.push('r.server_id=?');
        args.push(serverId);
    }
    return getDb()
        .prepare(`SELECT ${COLS} ${FROM} WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT ?`)
        .all(...args, Math.min(Math.max(1, limit | 0), 1000));
}

/** Startup: restores that were running when the controller stopped. */
export function markInterrupted() {
    return getDb()
        .prepare("UPDATE restores SET outcome='interrupted', error='Controller stopped during the restore', finished_at=? WHERE outcome='running'")
        .run(nowIso()).changes;
}
