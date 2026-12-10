// SHARE_ACCESS=sql: which SQL Servers run an operation on the shared backup
// folder. Every server of a database must see its files, so after a failover,
// or with a server switched off, another one does the work.
import * as serversRepo from '../store/repos/servers.js';
import * as databases from '../store/repos/databases.js';
import * as health from '../engine/health.js';

/**
 * Whether a server can run the share procedures now: enabled, not removed,
 * reachable at the last health check, its setup up to date, and (once its
 * health check has looked) reaching the shared backup folder.
 */
export function isUsable(server, serverHealth) {
    if (!server || !server.enabled || server.removed_at) return false;
    if (!serverHealth?.ok || serverHealth.setup?.ready !== true) return false;
    return serverHealth.share?.reachable !== false;
}

/**
 * Candidate server ids in the order they are asked: the one the operation
 * prefers (e.g. the server about to restore the file), the one that wrote the
 * file, the database's other servers (primary, secondaries, diverged copies),
 * then any other server: they all reach the same shared folder. Duplicates
 * and unusable servers are left out.
 */
export function orderCandidates({ preferId = null, writerId = null, replicaServerIds = [], otherServerIds = [], usable }) {
    const ids = [];
    for (const id of [preferId, writerId, ...replicaServerIds, ...otherServerIds]) {
        if (id != null && !ids.includes(id)) ids.push(id);
    }
    return ids.filter(usable);
}

/** The servers to ask, best first, as server rows. */
export function candidates({ databaseId = null, writerId = null, preferId = null } = {}) {
    const replicaServerIds = databaseId ? databases.replicas(databaseId).map((r) => r.server_id) : [];
    const otherServerIds = serversRepo.list().map((s) => s.id);
    const ids = orderCandidates({
        preferId,
        writerId,
        replicaServerIds,
        otherServerIds,
        usable: (id) => isUsable(serversRepo.get(id), health.getHealth(id)),
    });
    return ids.map((id) => serversRepo.get(id));
}
