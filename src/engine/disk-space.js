// Free space on the backup share, as the controller sees it: BACKUP_ROOT, and
// each server's own controller path of the share, if it has one. When the
// share is full, backups fail and log shipping stops. (Free space on the
// servers' data and log volumes is read by the health check: health.js.)
// With SHARE_ACCESS=sql the controller does not mount the share, so its free
// space is not read: no entries, no alerts.
// Each check also notes whether the controller sees the share there at all
// (reachable), for the backup share's webhook (engine/share-status.js).
import * as share from '../share/index.js';
import { freeSpace, seesShare } from '../share/filesystem.js';
import * as serversRepo from '../store/repos/servers.js';
import * as backups from '../store/repos/backups.js';
import { engineConfig } from './context.js';
import { log } from '../log.js';

const CHECK_MS = 60_000;
// A dead network share (CIFS, NFS) can hang file system calls: past this, the share counts as unreachable.
const TIMEOUT_MS = 20_000;
// How many backup folders to look for (share/filesystem.js seesShare).
const PROBES = 3;
const state = new Map(); // controller path -> { path, total, free, checkedAt, error, reachable, missing }
let timer = null;

const rootOf = (server) => server.controller_backup_root || engineConfig().backupRoot;

function withTimeout(promise, what) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} took longer than ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
        timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Reads the free space of every controller path of the share. */
export async function check() {
    if (!share.spaceSupported()) {
        state.clear();
        return;
    }
    const paths = new Set([engineConfig().backupRoot, ...serversRepo.list().filter((s) => s.enabled).map(rootOf)]);
    const probes = backups.newestPresent(PROBES);
    for (const path of paths) {
        const prev = state.get(path);
        let reach;
        try {
            reach = await withTimeout(seesShare(path, probes), 'Looking at the backup share');
        } catch (err) {
            reach = { sees: false, missing: null, error: err.message };
        }
        const seen = { reachable: reach.sees, missing: reach.missing };
        let next;
        try {
            const { total, free } = await withTimeout(freeSpace(path), 'Reading the free space of the backup share');
            next = { path, total, free, checkedAt: new Date().toISOString(), error: null, ...seen };
        } catch (err) {
            if (!prev?.error) log.warn('Could not read the free space of the backup share', { path, err });
            next = { path, total: null, free: null, checkedAt: new Date().toISOString(), error: reach.error ?? err.message, ...seen };
        }
        state.set(path, next);
    }
    for (const path of state.keys()) if (!paths.has(path)) state.delete(path);
}

/** The share as a server's backups reach it (its controller path), or null before the first check. */
export function shareOf(server) {
    return state.get(rootOf(server)) ?? null;
}

/** Every controller path of the share that could be read, with the servers using it. */
export function allShares() {
    const servers = serversRepo.list().filter((s) => s.enabled);
    return [...state.values()].filter((s) => !s.error).map((s) => ({ ...s, servers: servers.filter((x) => rootOf(x) === s.path).map((x) => x.name) }));
}

/** Whether the controller sees the share at each of its controller paths: [{ path, reachable, missing, error, checkedAt }]. */
export function reachability() {
    return [...state.values()].map(({ path, reachable, missing, error, checkedAt }) => ({ path, reachable, missing, error, checkedAt }));
}

/** Tests only: pretend a check found `entry` ({ total, free }) at `path`; null forgets it. */
export function _setForTests(path, entry) {
    if (entry === null) state.delete(path);
    else state.set(path, { path, checkedAt: new Date().toISOString(), error: null, ...entry });
}

export function start() {
    const loop = async () => {
        try {
            await check();
        } catch (err) {
            log.error('Backup share space check failed', { err });
        }
        timer = setTimeout(loop, CHECK_MS);
        timer.unref?.();
    };
    loop();
}

export function stop() {
    clearTimeout(timer);
    timer = null;
}
