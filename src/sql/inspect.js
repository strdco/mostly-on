// Read-only inspection of a SQL Server: instance info, database state, msdb history.
// Only reads, so a query that loses a deadlock runs again (pool.readQuery).
import { readQuery as query, T } from './pool.js';
import * as Q from './tsql.js';
import * as P from './privileged.js';
import path from 'node:path';
import { isWindowsPath } from '../paths.js';
import { shareAccess } from '../engine/context.js';

export const guid = (g) => (g ? String(g).trim().toLowerCase() : null);

export async function serverInfo(serverId) {
    const r = await query(serverId, Q.SERVER_INFO);
    const row = r.recordset[0];
    return {
        productVersion: row.product_version,
        majorVersion: Number.parseInt(String(row.product_version).split('.')[0], 10),
        edition: row.edition,
        engineEdition: row.engine_edition,
        defaultDataPath: row.default_data_path,
        defaultLogPath: row.default_log_path,
        // Only shown: Mostly-On backs up to the shared backup folder, never here.
        defaultBackupPath: row.default_backup_path,
        serverName: row.server_name,
        utcNow: row.utc_now,
        tzOffsetMinutes: row.tz_offset_minutes,
        host: hostOf(row),
    };
}

/**
 * Where the instance runs: { platform: 'Linux'|'Windows'|null, distribution,
 * release, container: e.g. 'LINUX CONTAINER', false when not in one, or null
 * when unknown (an older version, or a login the setup script has not given
 * VIEW SERVER STATE yet), name: the machine's (or container's) host name now;
 * @@SERVERNAME can still be an earlier one after a container is recreated }.
 */
export function hostOf(row) {
    const container = row.container_type ?? null;
    return { platform: row.host_platform ?? null, distribution: row.host_distribution ?? null, release: row.host_release ?? null, container: container === 'NONE' ? false : container, name: row.machine_name ?? null };
}

/** The files of a database on a server: [{ logicalName, physicalName, type }] (empty if it does not exist). */
export async function dbFiles(serverId, dbName) {
    const r = await query(serverId, Q.DB_FILES, { db: T.sysname(dbName) });
    return r.recordset.map((f) => ({ logicalName: f.logical_name, physicalName: f.physical_name, type: f.type_desc }));
}

export async function databases(serverId) {
    const r = await query(serverId, Q.DATABASES_STATE);
    return r.recordset.map((d) => ({
        name: d.name,
        databaseId: d.database_id,
        state: d.state_desc,
        recoveryModel: d.recovery_model_desc,
        userAccess: d.user_access_desc,
        isInStandby: !!d.is_in_standby,
        isReadOnly: !!d.is_read_only,
        familyGuid: guid(d.family_guid),
        recoveryForkGuid: guid(d.recovery_fork_guid),
        lastLogBackupLsn: d.last_log_backup_lsn,
        redoStartLsn: d.redo_start_lsn,
        redoStartForkGuid: guid(d.redo_start_fork_guid),
        // Sizes of its data and log files in bytes (bigint arrives as a string); null if unknown.
        dataBytes: d.data_bytes == null ? null : Number(d.data_bytes),
        logBytes: d.log_bytes == null ? null : Number(d.log_bytes),
    }));
}

/**
 * Free space where the databases' files are: [{ mount, total, free, databases: [names] }],
 * one per volume (its mount point; on Linux, where SQL Server does not report it, one per folder).
 */
export async function volumes(serverId) {
    const r = await query(serverId, Q.VOLUME_SPACE);
    const byMount = new Map();
    for (const row of r.recordset) {
        const mount = row.volume_mount_point || row.folder;
        const total = Number(row.total_bytes);
        const free = Number(row.available_bytes);
        if (!byMount.has(mount)) byMount.set(mount, { mount, total, free, databases: [] });
        const v = byMount.get(mount);
        v.free = Math.min(v.free, free); // folders on one volume, asked a moment apart
        if (!v.databases.includes(row.name)) v.databases.push(row.name);
    }
    return [...byMount.values()];
}

export async function dbBackupState(serverId, dbName) {
    const r = await query(serverId, Q.DB_BACKUP_STATE, { db: T.sysname(dbName) });
    const d = r.recordset[0];
    if (!d) return null;
    return {
        name: d.name,
        databaseId: d.database_id,
        isSnapshot: d.source_database_id != null,
        state: d.state_desc,
        recoveryModel: d.recovery_model_desc,
        isReadOnly: !!d.is_read_only,
        familyGuid: guid(d.family_guid),
        recoveryForkGuid: guid(d.recovery_fork_guid),
        lastLogBackupLsn: d.last_log_backup_lsn,
        differentialBaseLsn: d.differential_base_lsn,
        differentialBaseGuid: guid(d.differential_base_guid),
        // Owner, as '0x...' hex and login name; ownedByService is true while a
        // restored copy still belongs to Mostly-On's own login (fixed at recovery).
        ownerSid: d.owner_sid,
        ownerName: d.owner_name,
        ownedByService: !!d.owner_sid && d.owner_sid === d.service_login_sid,
    };
}

const startingUp = (s) => s?.state === 'RECOVERING' || (s?.state === 'ONLINE' && s.familyGuid === null);

/**
 * Reads a database's state again while it is starting up (RECOVERING), every
 * pollMs for up to waitMs, and returns the last state read. SQL Server Express
 * opens a database with AUTO_CLOSE on first use, and it shows as RECOVERING
 * for a moment, or as ONLINE while its log chain, family and fork still read as
 * NULL: taken at face value, that is a database without a log chain. Other
 * states (RECOVERY_PENDING, SUSPECT ...) return at once.
 */
export async function waitWhileStartingUp(read, { waitMs = 20_000, pollMs = 1_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
    const until = now() + waitMs;
    let state = await read();
    while (startingUp(state) && now() < until) {
        await sleep(pollMs);
        state = await read();
    }
    return state;
}

/** dbBackupState(), once the database has finished starting up (or after 20 s). */
export const dbBackupStateStarted = (serverId, dbName) => waitWhileStartingUp(() => dbBackupState(serverId, dbName));

/** dbRestoreState(), likewise: for anything that stops when a database is not ONLINE. */
export const dbRestoreStateStarted = (serverId, dbName) => waitWhileStartingUp(() => dbRestoreState(serverId, dbName));

/**
 * Whether the server is ready for Mostly-On: the signed helper procedures at
 * the version this controller needs, and the read permissions.
 * @returns {{ready: boolean, version: number|null, expected: number, problems: string[], login: string}}
 */
export async function helperStatus(server) {
    const r = (await query(server.id, Q.HELPER_STATUS)).recordset[0];
    return classifyHelperStatus(r, server, { shareAccess: shareAccess() });
}

/** Whether this SQL Server reaches the shared backup folder: { backup_root, reachable }. */
export async function shareCheck(serverId) {
    const c = P.shareCheck();
    return (await query(serverId, c.text, c.params)).recordset[0];
}

// With SHARE_ACCESS=sql, the procedures that must be signed with mostly_on_files: create_folder and delete_backup_file.
const FILES_SIGNED = 2;


/** A folder in one form, for comparing (as servers.validate() stores it; Windows paths ignore case). */
function folderKey(p) {
    if (!p) return null;
    if (isWindowsPath(p)) {
        const n = path.win32.normalize(p).toLowerCase();
        return /^[a-z]:\\$/.test(n) ? n : n.replace(/\\+$/, '');
    }
    return p.replace(/\/+$/, '') || '/';
}

/**
 * Pure part of helperStatus(), for tests. server: the registered server (its
 * folders). The mostly_on_files certificate only matters with shareAccess
 * 'sql'; the setup script does not create it otherwise.
 */
export function classifyHelperStatus(r, server = null, { shareAccess = 'filesystem' } = {}) {
    const problems = [];
    const expected = P.HELPER_VERSION;
    if (r.helper_version == null) problems.push('the helper procedures are not installed.');
    else if (r.helper_version !== expected) problems.push(`the helper procedures are version ${r.helper_version}, and this version of Mostly-On needs version ${expected}.`);
    else if (r.signed_procedures < r.procedures) problems.push('some helper procedures were changed after setup and are no longer signed.');
    else if (shareAccess === 'sql' && !r.files_signed) problems.push('the setup script was last run without SHARE_ACCESS=sql, so this server cannot create folders or delete backup files on the shared backup folder for Mostly-On. Download the setup script again and run it.');
    else if (shareAccess === 'sql' && r.files_signed < FILES_SIGNED) problems.push('the procedures that create folders and delete backup files on the shared backup folder are not signed with the mostly_on_files certificate.');
    else if (shareAccess === 'sql' && r.files_signer_sysadmin !== 1) problems.push('the login of the mostly_on_files certificate is not a member of sysadmin, so Mostly-On cannot create folders or delete backup files on the shared backup folder.');
    else if (!r.is_sysadmin && !r.can_execute) problems.push(`the login ${r.login_name} may not run the helper procedures.`);
    // The procedures only use the folders the setup script was run with, so a folder changed in Mostly-On needs the script again.
    if (server && r.helper_version === expected) {
        if (folderKey(r.setup_backup_root) !== folderKey(server.sql_backup_root)) {
            problems.push(`the setup script was last run with the shared backup folder ${r.setup_backup_root ?? '(none)'}, but this server's settings in Mostly-On say ${server.sql_backup_root}.`);
        }
        if (folderKey(r.setup_standby_root) !== folderKey(server.standby_root)) {
            const shown = (p) => p ?? 'the default data folder';
            problems.push(`the setup script was last run with ${shown(r.setup_standby_root)} as the folder for undo files, but this server's settings in Mostly-On say ${shown(server.standby_root)}.`);
        }
    }
    // Before the script's first run the login is expected to have no permissions: the script grants them.
    if (r.helper_version != null && !r.is_sysadmin && !(r.view_server_state && r.view_any_definition && r.read_msdb)) {
        problems.push(`the login ${r.login_name} is missing read permissions (VIEW SERVER STATE, VIEW ANY DEFINITION, or reading msdb).`);
    }
    return { ready: problems.length === 0, version: r.helper_version ?? null, expected, problems, login: r.login_name };
}

const TYPE_MAP = { D: 'FULL', I: 'DIFF', L: 'LOG' };

/** msdb backupset row -> catalog-shaped object. */
export function normalizeBackupset(r) {
    return {
        backupSetId: r.backup_set_id,
        backup_set_uuid: guid(r.backup_set_uuid),
        type: TYPE_MAP[r.type] || r.type,
        rawType: r.type,
        database_name: r.database_name,
        description: r.description,
        is_copy_only: r.is_copy_only ? 1 : 0,
        has_checksum: r.has_backup_checksums ? 1 : 0,
        is_damaged: !!r.is_damaged,
        size_bytes: r.file_size === null ? null : Number(r.file_size),
        first_lsn: r.first_lsn,
        last_lsn: r.last_lsn,
        checkpoint_lsn: r.checkpoint_lsn,
        database_backup_lsn: r.database_backup_lsn,
        differential_base_lsn: r.differential_base_lsn,
        differential_base_guid: guid(r.differential_base_guid),
        family_guid: guid(r.family_guid),
        first_recovery_fork_guid: guid(r.first_recovery_fork_guid),
        recovery_fork_guid: guid(r.last_recovery_fork_guid),
        fork_point_lsn: r.fork_point_lsn,
        backup_start: r.backup_start ? new Date(r.backup_start).toISOString() : null,
        backup_finish: r.backup_finish ? new Date(r.backup_finish).toISOString() : null,
        device: r.physical_device_name,
        deviceType: r.device_type,
    };
}

export async function backupsetByPath(serverId, dbName, sqlPath) {
    const r = await query(serverId, Q.BACKUPSET_BY_PATH, { db: T.sysname(dbName), path: T.nvarchar(sqlPath) });
    return r.recordset[0] ? normalizeBackupset(r.recordset[0]) : null;
}

/**
 * Restore state of a database on a (secondary) server, or null if it does
 * not exist. `position` is the next LSN the database needs: redo_start_lsn,
 * or the last_lsn of the newest restore in msdb when that is not available.
 */
export async function dbRestoreState(serverId, dbName) {
    const r = await query(serverId, Q.DB_RESTORE_STATE, { db: T.sysname(dbName) });
    const d = r.recordset[0];
    if (!d) return null;
    const standby = !!d.is_in_standby;
    const restoring = d.state_desc === 'RESTORING' || standby;
    return {
        name: d.name,
        state: d.state_desc,
        standby,
        restoring,
        userAccess: d.user_access_desc,
        recoveryForkGuid: guid(d.recovery_fork_guid),
        forkPointLsn: d.fork_point_lsn,
        lastLogBackupLsn: d.last_log_backup_lsn,
        familyGuid: guid(d.family_guid),
        redoStartLsn: d.redo_start_lsn,
        forkGuid: guid(d.redo_start_fork_guid),
        lastRestoreUuid: guid(d.last_restore_uuid),
        lastRestoreLsn: d.last_restore_lsn,
        lastRestoreAt: d.last_restore_at ? new Date(d.last_restore_at).toISOString() : null,
        position: restoring ? d.redo_start_lsn || d.last_restore_lsn || null : null,
    };
}

/** RESTORE FILELISTONLY: the database files inside a backup. */
export async function fileList(serverId, sqlPath) {
    const r = await P.run(serverId, P.fileListOnly({ path: sqlPath }), { timeoutMs: 300_000 });
    return r.recordset.map((f) => ({ logicalName: f.LogicalName, physicalName: f.PhysicalName, type: f.Type, fileId: Number(f.FileId) }));
}

/** RESTORE HEADERONLY, GUID columns only (read by name; LSN columns are not trusted). */
export async function headerOnly(serverId, sqlPath) {
    const r = await P.run(serverId, P.headerOnly({ path: sqlPath }), { timeoutMs: 120_000 });
    return r.recordset.map((h) => ({
        position: h.Position,
        backupSetGuid: guid(h.BackupSetGUID),
        familyGuid: guid(h.FamilyGUID),
        firstRecoveryForkGuid: guid(h.FirstRecoveryForkID),
        recoveryForkGuid: guid(h.RecoveryForkID),
        backupType: h.BackupType,
    }));
}

/**
 * The newest backup of each type of every database on a server, by any tool, per
 * family_guid (also of dropped databases): [{ name, familyGuid, type, backup_finish, device }].
 */
export async function latestBackups(serverId) {
    const r = await query(serverId, Q.LATEST_BACKUPS);
    return r.recordset.map((row) => ({
        name: row.database_name,
        familyGuid: guid(row.family_guid),
        type: TYPE_MAP[row.type],
        backup_finish: row.backup_finish ? new Date(row.backup_finish).toISOString() : null,
        device: row.physical_device_name ?? null,
    }));
}

/** One entry per backup set (multi-file sets are merged; devices listed). */
export async function backupsetsSince(serverId, dbName, familyGuid, sinceUtc) {
    const r = await query(serverId, Q.BACKUPSETS_SINCE, {
        db: T.sysname(dbName),
        family_guid: T.uniqueidentifier(familyGuid),
        since_utc: T.datetime2(sinceUtc),
    });
    const byUuid = new Map();
    for (const row of r.recordset) {
        const n = normalizeBackupset(row);
        const prev = byUuid.get(n.backup_set_uuid);
        if (prev) prev.devices.push(n.device);
        else byUuid.set(n.backup_set_uuid, { ...n, devices: [n.device] });
    }
    return [...byUuid.values()];
}
