// SHARE_ACCESS=filesystem: the shared backup folder is mounted in the
// controller (BACKUP_ROOT, or a server's controller_backup_root). This is the
// default, moved here unchanged from backup.js, restore.js, retention.js and
// reconcile.js; only the functions are async, like the SQL ones.
import fs from 'node:fs';
import path from 'node:path';
import * as serversRepo from '../store/repos/servers.js';
import { translatePath } from '../paths.js';
import { engineConfig, pathOpts } from '../engine/context.js';
import { log } from '../log.js';

export const spaceSupported = true;

let chmodWarned = false;

const controllerPath = (relPath, server) => translatePath(relPath, server, pathOpts('rel', 'controller'));

/**
 * mkdir -p for the controller-side directory (SQL Server's BACKUP does not
 * create folders on Windows). New folders are made group-writable with setgid,
 * so SQL Server's user can write into them; on shares that ignore modes
 * (SMB/CIFS), the mount options decide instead and the chmod is skipped.
 */
export async function ensureDir(server, relDir) {
    const absDir = controllerPath(relDir, server);
    let cur = absDir.slice(0, absDir.length - relDir.length).replace(/\/+$/, '') || '/';
    if (!fs.existsSync(cur)) throw new Error(`Backup root ${cur} does not exist on the controller (is the shared volume mounted?)`);
    for (const part of relDir.split('/')) {
        cur = path.posix.join(cur, part);
        if (fs.existsSync(cur)) continue;
        try {
            fs.mkdirSync(cur);
        } catch (err) {
            if (err.code === 'EEXIST') continue; // created meanwhile
            throw new Error(`Mostly-On cannot create the folder ${cur} on the backup share (${err.code || err.message}). Check that the share is mounted read-write for Mostly-On's user (uid ${process.getuid?.() ?? '?'}).`);
        }
        try {
            fs.chmodSync(cur, 0o2770); // umask would otherwise drop group write
        } catch (err) {
            if (!chmodWarned) {
                chmodWarned = true;
                log.warn('Cannot set permissions on new backup folders; the share decides them (mount options)', { folder: cur, err: err.code || err.message });
            }
        }
    }
}

/** Whether no file of that name exists yet (as `server` would write it). */
export async function isFree(server, relPath) {
    return !fs.existsSync(controllerPath(relPath, server));
}

/** Whether a cataloged file is on the share, as the controller sees it: true or false. */
export async function exists(file) {
    return fs.existsSync(controllerPath(file.rel_path, serversRepo.get(file.server_id)));
}

/**
 * Whether the controller sees a file just written: one result, for the
 * controller (serverId null). A wrong path mapping would silently break
 * shipping and retention.
 */
export async function visibleFrom(file) {
    const where = controllerPath(file.rel_path, serversRepo.get(file.server_id));
    return [{ serverId: null, name: 'the controller', visible: fs.existsSync(where), path: where }];
}

/** Deletes a cataloged file; refuses to follow symlinks out of the backup root. 'deleted' or 'missing'. */
export async function remove(file) {
    const abs = controllerPath(file.rel_path, serversRepo.get(file.server_id));
    const root = abs.slice(0, abs.length - file.rel_path.length).replace(/\/+$/, '') || '/';
    const realRoot = fs.realpathSync(root);
    let realFile;
    try {
        realFile = fs.realpathSync(abs);
    } catch (err) {
        if (err.code === 'ENOENT') return 'missing';
        throw err;
    }
    if (!realFile.startsWith(realRoot + path.sep)) throw new Error(`Refusing to delete ${abs}: resolves outside the backup root`);
    fs.unlinkSync(realFile);
    return 'deleted';
}

/** Size and free space of the filesystem holding a controller path (engine/disk-space.js). */
export async function freeSpace(controllerRoot) {
    const s = await fs.promises.statfs(controllerRoot);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

/** Names of the files in a backup folder under BACKUP_ROOT, or null if it cannot be read. */
export async function list(relDir) {
    try {
        return fs.readdirSync(path.join(engineConfig().backupRoot, relDir));
    } catch {
        return null;
    }
}
