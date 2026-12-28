// SHARE_ACCESS=filesystem: the shared backup folder is mounted in the
// controller (BACKUP_ROOT, or a server's controller_backup_root). This is the
// default, moved here from backup.js, restore.js, retention.js and reconcile.js.
// Every call is asynchronous: on a network share (SMB/CIFS, NFS) one file
// system call can take a while, and a synchronous one would hold up the whole
// controller meanwhile, the dashboard included.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as serversRepo from '../store/repos/servers.js';
import { translatePath } from '../paths.js';
import { engineConfig, pathOpts } from '../engine/context.js';
import { log } from '../log.js';

export const spaceSupported = true;

let chmodWarned = false;

/** Whether a path exists, as fs.existsSync() says it (any error: false), without blocking. */
async function pathExists(p) {
    try {
        await fs.promises.access(p);
        return true;
    } catch {
        return false;
    }
}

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
    if (!(await pathExists(cur))) throw new Error(`Backup root ${cur} does not exist on the controller (is the shared volume mounted?)`);
    for (const part of relDir.split('/')) {
        cur = path.posix.join(cur, part);
        if (await pathExists(cur)) continue;
        try {
            await fs.promises.mkdir(cur);
        } catch (err) {
            if (err.code === 'EEXIST') continue; // created meanwhile
            throw new Error(`Mostly-On cannot create the folder ${cur} on the backup share (${err.code || err.message}). Check that the share is mounted read-write for Mostly-On's user (uid ${process.getuid?.() ?? '?'}).`);
        }
        try {
            await fs.promises.chmod(cur, 0o2770); // umask would otherwise drop group write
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
    return !(await pathExists(controllerPath(relPath, server)));
}

/** Whether a cataloged file is on the share, as the controller sees it: true or false. */
export async function exists(file) {
    return pathExists(controllerPath(file.rel_path, serversRepo.get(file.server_id)));
}

/**
 * exists() for many files: a Map of file id to true or false. Each folder is
 * listed once, instead of asking about each file (a restore plan can hold
 * thousands of log backups); a file not in its folder's listing is asked about
 * on its own, as is every file of a folder that cannot be listed.
 */
export async function existsAll(files) {
    const found = new Map();
    const folders = new Map(); // controller folder -> [{ file, name }]
    for (const f of files) {
        const abs = controllerPath(f.rel_path, serversRepo.get(f.server_id));
        const dir = path.dirname(abs);
        if (!folders.has(dir)) folders.set(dir, []);
        folders.get(dir).push({ file: f, name: path.basename(abs) });
    }
    for (const [dir, inFolder] of folders) {
        const names = await fs.promises.readdir(dir).then((n) => new Set(n), () => null);
        for (const { file, name } of inFolder) found.set(file.id, names?.has(name) ? true : await exists(file));
    }
    return found;
}

/**
 * Whether the controller sees a file just written: one result, for the
 * controller (serverId null). A wrong path mapping would silently break
 * shipping and retention.
 */
export async function visibleFrom(file) {
    const where = controllerPath(file.rel_path, serversRepo.get(file.server_id));
    return [{ serverId: null, name: 'the controller', visible: await pathExists(where), path: where }];
}

/** Deletes a cataloged file; refuses to follow symlinks out of the backup root. 'deleted' or 'missing'. */
export async function remove(file) {
    const abs = controllerPath(file.rel_path, serversRepo.get(file.server_id));
    const root = abs.slice(0, abs.length - file.rel_path.length).replace(/\/+$/, '') || '/';
    const realRoot = await fs.promises.realpath(root);
    let realFile;
    try {
        realFile = await fs.promises.realpath(abs);
    } catch (err) {
        if (err.code === 'ENOENT') return 'missing';
        throw err;
    }
    if (!realFile.startsWith(realRoot + path.sep)) throw new Error(`Refusing to delete ${abs}: resolves outside the backup root`);
    await fs.promises.unlink(realFile);
    return 'deleted';
}

/**
 * Whether the controller sees the share at a controller path (engine/disk-space.js),
 * and not an empty folder in its place: a share that failed to mount leaves its
 * empty mount point. So, as with SHARE_ACCESS=sql (share/sql.js seesShare), it
 * must also see one of the folders Mostly-On wrote backups to most recently
 * (probes: relative paths of backup files). With no backups yet, the folder
 * existing is enough. Returns { sees, missing }.
 */
export async function seesShare(controllerRoot, probes) {
    if (!(await pathExists(controllerRoot))) return { sees: false, missing: null };
    for (const rel of probes) {
        if (await pathExists(path.posix.join(controllerRoot, path.posix.dirname(rel)))) return { sees: true, missing: null };
    }
    return probes.length ? { sees: false, missing: path.posix.dirname(probes[0]) } : { sees: true, missing: null };
}

/** Size and free space of the filesystem holding a controller path (engine/disk-space.js). */
export async function freeSpace(controllerRoot) {
    const s = await fs.promises.statfs(controllerRoot);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

// The DOS attributes of a file on an SMB mount, as Linux's SMB client shows them:
// four bytes, little-endian. Listing a file's attributes leaves this one out; it
// has to be asked for by name.
const DOS_ATTRIBUTES = 'user.cifs.dosattrib';
const HIDDEN = 0x2;
const NORMAL = 0x80;
const ATTR_TIMEOUT_MS = 30_000;
// getfattr's answers for a file system without DOS attributes (NFS, a local
// disk, SMB mounted with nouser_xattr), and for a file that is gone already.
const NOTHING_TO_UNHIDE = /No such attribute|Operation not supported|No such file or directory/;

// Node cannot read or write extended attributes: the image has the attr package for it.
const runTool = (cmd, args) =>
    promisify(execFile)(cmd, args, { timeout: ATTR_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' } });
let run = runTool;
let unhideWarned = false;

/** Tests only: replace the calls to getfattr and setfattr; null restores them. */
export function _setForTests({ run: r = null } = {}) {
    run = r ?? runTool;
    unhideWarned = false;
}

/**
 * Clears the "hidden" attribute of a backup file on an SMB share, and keeps its
 * other attributes. SQL Server on Linux writes a backup under a temporary name,
 * links it to its final name and deletes the temporary one. Linux's SMB client
 * can mark a file it deletes as hidden, and both names are the same file, so
 * the finished backup ends up hidden from anyone who looks at the share from
 * Windows. Linux itself does not show it. The backup is fine either way, so
 * this never throws: a failure is logged, once.
 * Returns whether the file was hidden and no longer is.
 */
export async function unhide(file) {
    let abs;
    try {
        abs = controllerPath(file.rel_path, serversRepo.get(file.server_id));
        const { stdout } = await run('getfattr', ['--absolute-names', '-n', DOS_ATTRIBUTES, '-e', 'hex', abs]);
        const hex = /=0x([0-9a-f]{8})\s*$/i.exec(stdout)?.[1];
        if (!hex) throw new Error(`Unexpected answer from getfattr: ${stdout.trim()}`);
        const value = Buffer.from(hex, 'hex');
        const attributes = value.readUInt32LE();
        if (!(attributes & HIDDEN)) return false;
        // SMB takes 0 as "leave the attributes as they are", so a file with none left is NORMAL.
        value.writeUInt32LE((attributes & ~HIDDEN) >>> 0 || NORMAL);
        await run('setfattr', ['-n', DOS_ATTRIBUTES, '-v', `0x${value.toString('hex')}`, abs]);
        log.debug('Cleared the "hidden" attribute of a new backup file', { file: abs });
        return true;
    } catch (err) {
        if (NOTHING_TO_UNHIDE.test(err.stderr ?? '')) return false;
        if (!unhideWarned) {
            unhideWarned = true;
            log.warn('Cannot check or clear the "hidden" attribute of new backup files; on an SMB share, Windows may not show them. The backups themselves are fine', {
                file: abs ?? file.rel_path,
                err: err.stderr?.trim() || err.message,
            });
        }
        return false;
    }
}

/** Names of the files in a backup folder under BACKUP_ROOT, or null if it cannot be read. */
export async function list(relDir) {
    try {
        return await fs.promises.readdir(path.join(engineConfig().backupRoot, relDir));
    } catch {
        return null;
    }
}
