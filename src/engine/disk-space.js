// Free space on the backup share, as the controller sees it: BACKUP_ROOT, and
// each server's own controller path of the share, if it has one. When the
// share is full, backups fail and log shipping stops. (Free space on the
// servers' data and log volumes is read by the health check: health.js.)
import fs from 'node:fs';
import * as serversRepo from '../store/repos/servers.js';
import { engineConfig } from './context.js';
import { log } from '../log.js';

const CHECK_MS = 60_000;
const state = new Map(); // controller path -> { path, total, free, checkedAt, error }
let timer = null;

const rootOf = (server) => server.controller_backup_root || engineConfig().backupRoot;

/** Reads the free space of every controller path of the share. */
export async function check() {
    const paths = new Set([engineConfig().backupRoot, ...serversRepo.list().filter((s) => s.enabled).map(rootOf)]);
    for (const path of paths) {
        const prev = state.get(path);
        let next;
        try {
            const s = await fs.promises.statfs(path);
            next = { path, total: s.blocks * s.bsize, free: s.bavail * s.bsize, checkedAt: new Date().toISOString(), error: null };
        } catch (err) {
            if (!prev?.error) log.warn('Could not read the free space of the backup share', { path, err });
            next = { path, total: null, free: null, checkedAt: new Date().toISOString(), error: err.message };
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
