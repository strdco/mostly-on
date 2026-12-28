// SHARE_ACCESS=sql: the shared backup folder through the SQL Servers' helper
// procedures (file_info, list_folder, create_folder, delete_backup_file). The
// controller sends paths relative to the shared folder; each SQL Server builds
// the full path from its own setup. Nothing is mounted in the controller.
import path from 'node:path';
import * as P from '../sql/privileged.js';
import { sqlErrorText } from '../sql/pool.js';
import { candidates as defaultCandidates } from './agents.js';
import * as backups from '../store/repos/backups.js';
import { log } from '../log.js';

export const spaceSupported = false;

const TIMEOUT_MS = 30_000;

// Error numbers of the procedures. 50060, a relative path in the wrong form, is
// the only one every server would give the same way. 50065, a file this server
// will not delete, may be about its own service account's rights on the share.
const WRONG_PATH = 50060;
const NOT_DELETED = 50065;

// seesShare() looks for the folders of the newest backup file of up to this many databases.
const PROBES = 3;
const defaultProbes = () => backups.newestPresent(PROBES);

let runOnServer = (serverId, c) => P.run(serverId, c, { timeoutMs: TIMEOUT_MS });
let candidatesOf = defaultCandidates;
let probesOf = defaultProbes;

/** Tests only: replace the call to SQL Server, the choice of servers and the probed files; null restores them. */
export function _setForTests({ run = null, candidates = null, probes = null } = {}) {
    runOnServer = run ?? ((serverId, c) => P.run(serverId, c, { timeoutMs: TIMEOUT_MS }));
    candidatesOf = candidates ?? defaultCandidates;
    probesOf = probes ?? defaultProbes;
}

const errorNumber = (err) => err?.number ?? err?.originalError?.info?.number;
const rows = async (server, c) => (await runOnServer(server.id, c))?.recordset ?? [];

const fileCandidates = (file, prefer) => candidatesOf({ databaseId: file.database_id, writerId: file.server_id, preferId: prefer ?? null });

/**
 * Whether `server` sees the shared backup folder itself, and not an empty folder
 * in its place: on Linux, a share that failed to mount leaves its empty mount
 * point, and SQL Server would create folders and write backups there, on its own
 * disk. So the server must see at least one of the backup folders Mostly-On wrote
 * to most recently (those of the newest file of up to PROBES databases). With no
 * backups in the catalog yet there is nothing to look for: true.
 * Returns { sees, missing }; missing: the newest of those folders, when it sees none.
 * An error (unreachable, timeout) is thrown: nothing could be checked.
 */
export async function seesShare(server) {
    const probes = probesOf();
    for (const rel of probes) {
        const [r] = await rows(server, P.fileInfo({ rel }));
        if (r?.folder_exists || r?.file_exists) return { sees: true, missing: null };
    }
    return probes.length ? { sees: false, missing: path.posix.dirname(probes[0]) } : { sees: true, missing: null };
}

/**
 * Creates <folder>/<type> on the server that is about to write there, once it
 * is clear that the server sees the share (seesShare): otherwise the folder,
 * and the backup after it, would land on the server's own disk.
 */
export async function ensureDir(server, relDir) {
    const { sees, missing } = await seesShare(server);
    if (!sees) {
        throw new Error(
            `${server.name} does not see ${missing} on the shared backup folder, where Mostly-On has written backups, so its share is probably not mounted. ` +
                `Mostly-On does not let it create folders or write backups there, because they would land on its own disk. Check the share on ${server.name}.`,
        );
    }
    await rows(server, P.createFolder({ rel: relDir }));
}

/** Whether no file of that name exists yet, asked to the server that will write it. */
export async function isFree(server, relPath) {
    const [r] = await rows(server, P.fileInfo({ rel: relPath }));
    return !r?.file_exists;
}

/**
 * Whether a cataloged file is on the share: true as soon as one server sees it,
 * false if at least one server sees its folder without the file and none saw
 * it, 'unknown' if no server could tell. A server that does not see the folder
 * either cannot tell: it may have lost the share, and an unmounted mount point
 * is just an empty folder. `prefer`: the server asked first.
 */
export async function exists(file, { prefer = null } = {}) {
    let answered = false;
    for (const server of fileCandidates(file, prefer)) {
        try {
            const [r] = await rows(server, P.fileInfo({ rel: file.rel_path }));
            if (r?.file_exists) return true;
            if (r?.folder_exists) answered = true;
        } catch (err) {
            if (errorNumber(err) === WRONG_PATH) throw err;
            log.debug('A SQL Server could not check a backup file; trying the next one', { server: server.name, err: sqlErrorText(err) });
        }
    }
    return answered ? false : 'unknown';
}

/**
 * exists() for many files, with one listing per backup folder instead of a
 * round trip per file: a Map of file id to true, false or 'unknown'. A file
 * the catalog has as present but the listing does not show is checked on its
 * own, so one server's listing never makes it missing.
 */
export async function existsAll(files) {
    const found = new Map();
    const folders = new Map(); // relDir -> its files
    for (const f of files) {
        const relDir = path.posix.dirname(f.rel_path);
        folders.set(relDir, [...(folders.get(relDir) ?? []), f]);
    }
    for (const [relDir, inFolder] of folders) {
        const names = await list(relDir, { databaseId: inFolder[0].database_id });
        const listed = new Set(names);
        for (const f of inFolder) {
            if (!names) found.set(f.id, 'unknown');
            else if (listed.has(path.posix.basename(f.rel_path))) found.set(f.id, true);
            else found.set(f.id, f.file_status === 'present' ? await exists(f) : false);
        }
    }
    return found;
}

/**
 * Whether each of `servers` sees a file just written: [{ serverId, name,
 * visible: true|false|null, error }]. null: the server could not be asked.
 */
export async function visibleFrom(file, servers) {
    const results = [];
    for (const server of servers) {
        try {
            const [r] = await rows(server, P.fileInfo({ rel: file.rel_path }));
            results.push({ serverId: server.id, name: server.name, visible: !!r?.file_exists, error: null });
        } catch (err) {
            results.push({ serverId: server.id, name: server.name, visible: null, error: sqlErrorText(err) });
        }
    }
    return results;
}

/**
 * Deletes a cataloged backup file: 'deleted', 'missing', or 'postponed' when no
 * server that reaches the share could do it now (the file stays 'present').
 * Servers may have different rights on the share, so when one will not delete
 * the file the next one is asked; the refusal is thrown if none deletes it.
 * `skip`: ids of servers not to ask; a server that does not answer (timeout,
 * no connection) is added, so a run of many files waits for it only once.
 */
export async function remove(file, { skip = new Set() } = {}) {
    let refusal = null;
    for (const server of fileCandidates(file)) {
        if (skip.has(server.id)) continue;
        let outcome;
        try {
            [{ outcome } = {}] = await rows(server, P.deleteBackupFile({ rel: file.rel_path }));
        } catch (err) {
            const number = errorNumber(err);
            if (number === WRONG_PATH) throw err;
            if (number === NOT_DELETED) refusal ??= err;
            if (number === undefined) skip.add(server.id); // not an error from SQL Server: it did not answer
            log.debug('A SQL Server could not delete a backup file; trying the next one', { server: server.name, err: sqlErrorText(err) });
            continue;
        }
        if (outcome === 'deleted') return 'deleted';
        // After a refusal the file was there a moment ago: "missing" from another server does not settle it.
        if (outcome === 'missing' && !refusal) return 'missing';
        // no_folder: this server may have lost the share, so it cannot tell.
        if (outcome !== 'missing' && outcome !== 'no_folder') throw new Error(`Unexpected answer from ${server.name} deleting ${file.rel_path}: ${outcome}`);
    }
    if (refusal) throw refusal;
    return 'postponed';
}

/** Not possible here: SQL Server has no supported way to change a file's attributes (see filesystem.js). */
export async function unhide() {
    return false;
}

/** Names of the files in a backup folder (<folder>/<type>), from the first server that sees it; null if none does. */
export async function list(relDir, { databaseId = null } = {}) {
    for (const server of candidatesOf({ databaseId })) {
        try {
            return (await rows(server, P.listFolder({ rel: relDir }))).filter((r) => !r.is_directory).map((r) => r.name);
        } catch (err) {
            if (errorNumber(err) === WRONG_PATH) throw err;
            log.debug('A SQL Server could not list a backup folder; trying the next one', { server: server.name, err: sqlErrorText(err) });
        }
    }
    return null;
}
