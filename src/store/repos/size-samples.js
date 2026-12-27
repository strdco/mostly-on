// Sizes of databases and volumes over time (migration 022, engine/growth.js).
import { getDb } from '../db.js';

/** When a server's databases or volumes were last recorded (ISO), or null. */
export function lastAt(serverId, kind) {
    return getDb().prepare('SELECT MAX(at) FROM size_samples WHERE server_id=? AND kind=?').pluck().get(serverId, kind) ?? null;
}

/** Records sizes: entries [{ name, bytes }]. */
export function add(serverId, kind, at, entries) {
    const insert = getDb().prepare('INSERT OR REPLACE INTO size_samples (server_id, kind, at, name, bytes) VALUES (?, ?, ?, ?, ?)');
    getDb().transaction(() => entries.forEach((e) => insert.run(serverId, kind, at, e.name, Math.round(e.bytes))))();
}

/** Every size recorded since `since` (ISO), oldest first: [{ name, at, bytes }]. */
export function since(serverId, kind, since) {
    return getDb().prepare('SELECT name, at, bytes FROM size_samples WHERE server_id=? AND kind=? AND at>=? ORDER BY at').all(serverId, kind, since);
}

/** Deletes sizes of a kind recorded before `cutoff` (ISO). */
export function prune(kind, cutoff) {
    return getDb().prepare('DELETE FROM size_samples WHERE kind=? AND at<?').run(kind, cutoff).changes;
}
