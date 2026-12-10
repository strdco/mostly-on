// SHARE_ACCESS=sql: the shared backup folder through the SQL Servers' helper
// procedures (file_info, list_folder, create_folder, delete_backup_file). The
// controller sends paths relative to the shared folder; each SQL Server builds
// the full path from its own setup. Nothing is mounted in the controller.
import * as P from '../sql/privileged.js';
import { sqlErrorText } from '../sql/pool.js';
import { candidates as defaultCandidates } from './agents.js';
import { log } from '../log.js';

export const spaceSupported = false;

const TIMEOUT_MS = 30_000;

// Error numbers of the procedures that every server would give the same way:
// a relative path in the wrong form, or a file SQL Server will not delete.
const FINAL_ERRORS = new Set([50060, 50064, 50065]);

let runOnServer = (serverId, c) => P.run(serverId, c, { timeoutMs: TIMEOUT_MS });
let candidatesOf = defaultCandidates;

/** Tests only: replace the call to SQL Server and the choice of servers; null restores them. */
export function _setForTests({ run = null, candidates = null } = {}) {
    runOnServer = run ?? ((serverId, c) => P.run(serverId, c, { timeoutMs: TIMEOUT_MS }));
    candidatesOf = candidates ?? defaultCandidates;
}

const errorNumber = (err) => err?.number ?? err?.originalError?.info?.number;
const rows = async (server, c) => (await runOnServer(server.id, c))?.recordset ?? [];

/**
 * Runs `ask` on each candidate in turn until one answers. An error that every
 * server would give the same way is thrown at once; any other (unreachable,
 * timeout) moves on to the next server. Returns { server, value }, or null if
 * none answered.
 */
async function firstAnswer(servers, ask) {
    for (const server of servers) {
        try {
            return { server, value: await ask(server) };
        } catch (err) {
            if (FINAL_ERRORS.has(errorNumber(err))) throw err;
            log.debug('A SQL Server could not answer about the shared backup folder; trying the next one', { server: server.name, err: sqlErrorText(err) });
        }
    }
    return null;
}

const fileCandidates = (file, prefer) => candidatesOf({ databaseId: file.database_id, writerId: file.server_id, preferId: prefer ?? null });

/** Creates <folder>/<type> on the server that is about to write there. */
export async function ensureDir(server, relDir) {
    await rows(server, P.createFolder({ rel: relDir }));
}

/** Whether no file of that name exists yet, asked to the server that will write it. */
export async function isFree(server, relPath) {
    const [r] = await rows(server, P.fileInfo({ rel: relPath }));
    return !r?.file_exists;
}

/**
 * Whether a cataloged file is on the share: true as soon as one server sees it,
 * false if at least one server answered and none saw it, 'unknown' if no
 * server could answer (none reachable). `prefer`: the server asked first.
 */
export async function exists(file, { prefer = null } = {}) {
    let answered = false;
    for (const server of fileCandidates(file, prefer)) {
        try {
            const [r] = await rows(server, P.fileInfo({ rel: file.rel_path }));
            if (r?.file_exists) return true;
            answered = true;
        } catch (err) {
            if (FINAL_ERRORS.has(errorNumber(err))) throw err;
            log.debug('A SQL Server could not check a backup file; trying the next one', { server: server.name, err: sqlErrorText(err) });
        }
    }
    return answered ? false : 'unknown';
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
 */
export async function remove(file) {
    const answer = await firstAnswer(fileCandidates(file), async (server) => {
        const [r] = await rows(server, P.deleteBackupFile({ rel: file.rel_path }));
        return r?.outcome;
    });
    if (!answer) return 'postponed';
    if (answer.value !== 'deleted' && answer.value !== 'missing') throw new Error(`Unexpected answer from ${answer.server.name} deleting ${file.rel_path}: ${answer.value}`);
    return answer.value;
}

/** Names of the files in a backup folder (<folder>/<type>), or null if no server could tell. */
export async function list(relDir, { databaseId = null } = {}) {
    const answer = await firstAnswer(candidatesOf({ databaseId }), async (server) => (await rows(server, P.listFolder({ rel: relDir }))).filter((r) => !r.is_directory).map((r) => r.name));
    return answer ? answer.value : null;
}
