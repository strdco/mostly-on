// Published SQL Server builds (migration 019, engine/sql-updates.js).
import { getDb } from '../db.js';

/** Every known level: [{ major, cu, gdr, build }]. */
export function all() {
    return getDb().prepare('SELECT major, cu, gdr, build FROM sql_builds').all();
}

/** Whether a level's build is known. */
export function has(major, cu, gdr) {
    return !!getDb().prepare('SELECT 1 FROM sql_builds WHERE major=? AND cu=? AND gdr=?').get(major, cu, gdr);
}

export function add({ major, cu, gdr, build, digest }) {
    getDb().prepare('INSERT OR IGNORE INTO sql_builds (major, cu, gdr, build, digest) VALUES (?, ?, ?, ?, ?)').run(major, cu, gdr, build, digest);
}

/** The newest level per major: [{ major, cu, gdr }]. */
export function latest() {
    return getDb().prepare('SELECT major, cu, gdr FROM sql_build_latest').all();
}

export function setLatest(major, cu, gdr) {
    getDb()
        .prepare('INSERT INTO sql_build_latest (major, cu, gdr) VALUES (?, ?, ?) ON CONFLICT (major) DO UPDATE SET cu=excluded.cu, gdr=excluded.gdr')
        .run(major, cu, gdr);
}

/** When the builds were last read without problems (ISO), or null. */
export function succeededAt() {
    return getDb().prepare('SELECT succeeded_at FROM sql_build_check WHERE id=1').get()?.succeeded_at ?? null;
}

export function setSucceededAt(iso) {
    getDb().prepare('INSERT INTO sql_build_check (id, succeeded_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET succeeded_at=excluded.succeeded_at').run(iso);
}
