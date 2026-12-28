// Every read-only T-SQL statement the controller sends lives in this file.
// Privileged actions (BACKUP, RESTORE, ALTER DATABASE, KILL) are calls to the
// signed helper procedures: see privileged.js and sql/mostly-on-helpers.sql.
//
// Rules:
//  * Values (database names, paths, LSNs) are always @parameters.
//  * These run as Mostly-On's own login, which only has read access
//    (VIEW SERVER STATE, VIEW ANY DEFINITION, msdb db_datareader).
//  * LSN columns are CAST to varchar(25) because the driver would otherwise
//    turn numeric(25,0) into a lossy JS number.
//  * msdb datetimes are server-local; they are converted to UTC datetime2 here.

// Converts a server-local datetime column to UTC datetime2(3).
const utc = (col) => `CONVERT(datetime2(3), SWITCHOFFSET(TODATETIMEOFFSET(${col}, DATEPART(TZOFFSET, SYSDATETIMEOFFSET())), 0))`;

// Also where it runs: the host (sys.dm_os_host_info) and whether that is a
// container (sys.dm_os_sys_info.container_type_desc: NONE, LINUX CONTAINER ...).
// Read through sp_executesql, so an older version without them still answers.
export const SERVER_INFO = `
SET NOCOUNT ON;
DECLARE @platform nvarchar(256)=NULL, @distribution nvarchar(256)=NULL, @release nvarchar(256)=NULL, @container nvarchar(60)=NULL;

-- sys.dm_os_sys_info needs VIEW SERVER STATE (VIEW SERVER PERFORMANCE STATE from 2022), which a new
-- login only gets from the setup script, and hardened servers may revoke sys.dm_os_host_info from public.
-- Without them the platform is unknown, but the server is reachable and the check goes on.
IF (OBJECT_ID(N'sys.dm_os_host_info') IS NOT NULL) BEGIN;
    BEGIN TRY;
        EXEC sys.sp_executesql N'SELECT @p=h.host_platform, @d=h.host_distribution, @r=h.host_release FROM sys.dm_os_host_info AS h;',
            N'@p nvarchar(256) OUTPUT, @d nvarchar(256) OUTPUT, @r nvarchar(256) OUTPUT', @p=@platform OUTPUT, @d=@distribution OUTPUT, @r=@release OUTPUT;
    END TRY
    BEGIN CATCH;
        SET @platform=NULL;
    END CATCH;
END;
IF (COL_LENGTH(N'sys.dm_os_sys_info', N'container_type_desc') IS NOT NULL) BEGIN;
    BEGIN TRY;
        EXEC sys.sp_executesql N'SELECT @c=i.container_type_desc FROM sys.dm_os_sys_info AS i;', N'@c nvarchar(60) OUTPUT', @c=@container OUTPUT;
    END TRY
    BEGIN CATCH;
        SET @container=NULL;
    END CATCH;
END;

SELECT CONVERT(nvarchar(128), SERVERPROPERTY(N'ProductVersion')) AS product_version,
       CONVERT(nvarchar(128), SERVERPROPERTY(N'Edition')) AS edition,
       CONVERT(int, SERVERPROPERTY(N'EngineEdition')) AS engine_edition,
       CONVERT(nvarchar(260), SERVERPROPERTY(N'InstanceDefaultDataPath')) AS default_data_path,
       CONVERT(nvarchar(260), SERVERPROPERTY(N'InstanceDefaultLogPath')) AS default_log_path,
       CONVERT(nvarchar(260), SERVERPROPERTY(N'InstanceDefaultBackupPath')) AS default_backup_path,
       CONVERT(nvarchar(128), @@SERVERNAME) AS server_name,
       CONVERT(nvarchar(128), SERVERPROPERTY(N'MachineName')) AS machine_name,
       SYSUTCDATETIME() AS utc_now,
       DATEPART(TZOFFSET, SYSDATETIMEOFFSET()) AS tz_offset_minutes,
       @platform AS host_platform,
       @distribution AS host_distribution,
       @release AS host_release,
       @container AS container_type;`;

// The files of a database as they are on this server (for RESTORE ... REPLACE in place).
export const DB_FILES = `
SELECT mf.name AS logical_name, mf.physical_name, mf.type_desc
FROM sys.master_files AS mf
WHERE mf.database_id=DB_ID(@db);`;

// One row per database (the system databases too, but never tempdb or a
// database snapshot) with everything the health/shipping logic needs.
// redo_start_lsn/redo_start_fork_guid are only populated while RESTORING.
export const DATABASES_STATE = `
SELECT d.name,
       d.database_id,
       d.state_desc,
       d.recovery_model_desc,
       d.user_access_desc,
       d.is_in_standby,
       d.is_read_only,
       CONVERT(char(36), drs.family_guid) AS family_guid,
       CONVERT(char(36), drs.recovery_fork_guid) AS recovery_fork_guid,
       CAST(drs.last_log_backup_lsn AS varchar(25)) AS last_log_backup_lsn,
       CAST(files.redo_start_lsn AS varchar(25)) AS redo_start_lsn,
       files.redo_start_fork_guid,
       files.data_bytes,
       files.log_bytes
FROM sys.databases AS d
LEFT JOIN sys.database_recovery_status AS drs ON drs.database_id=d.database_id
OUTER APPLY (
    SELECT MIN(CASE WHEN mf.type=0 THEN mf.redo_start_lsn END) AS redo_start_lsn,
           MIN(CASE WHEN mf.type=0 AND mf.file_id=1 THEN CONVERT(char(36), mf.redo_start_fork_guid) END) AS redo_start_fork_guid,
           -- Allocated file sizes (size is in 8 KB pages), not the space used inside them.
           SUM(CASE WHEN mf.type=0 THEN CAST(mf.size AS bigint)*8192 END) AS data_bytes,
           SUM(CASE WHEN mf.type=1 THEN CAST(mf.size AS bigint)*8192 END) AS log_bytes
    FROM sys.master_files AS mf
    WHERE mf.database_id=d.database_id
    ) AS files
WHERE d.database_id!=2
  AND d.source_database_id IS NULL
ORDER BY d.name;`;

export { utc };

// Free space where each database's files are (tempdb too: one row per database
// and folder). sys.dm_os_volume_stats answers nothing for a database that is
// RESTORING (a secondary), and each call costs a few milliseconds, so it is
// asked once per folder, for a file of an ONLINE database there if any, and
// the answer counts for every file in that folder. volume_mount_point is NULL
// on Linux: the caller then tells volumes apart by folder.
export const VOLUME_SPACE = `
WITH files AS (
    SELECT d.name,
           d.state_desc,
           mf.database_id,
           mf.file_id,
           LEFT(mf.physical_name, LEN(mf.physical_name)-CHARINDEX(N'/', REVERSE(REPLACE(mf.physical_name, N'\\', N'/')))) AS folder
    FROM sys.master_files AS mf
    INNER JOIN sys.databases AS d ON d.database_id=mf.database_id),
probes AS (
    SELECT f.folder,
           f.database_id,
           f.file_id,
           ROW_NUMBER() OVER (PARTITION BY f.folder ORDER BY (CASE WHEN f.state_desc=N'ONLINE' THEN 0 ELSE 1 END), f.database_id, f.file_id) AS rn
    FROM files AS f),
space AS (
    SELECT p.folder, vs.volume_mount_point, vs.total_bytes, vs.available_bytes
    FROM (SELECT p.folder, p.database_id, p.file_id FROM probes AS p WHERE p.rn=1) AS p
    CROSS APPLY sys.dm_os_volume_stats(p.database_id, p.file_id) AS vs)

SELECT DISTINCT f.name, f.folder, s.volume_mount_point, s.total_bytes, s.available_bytes
FROM files AS f
INNER JOIN space AS s ON s.folder=f.folder
ORDER BY f.folder, f.name;`;

// --- backup engine ----------------------------------------------------------

// Fresh state of one database on its primary, right before a backup.
// differential_base_* identify the FULL a DIFF taken now would be based on.
export const DB_BACKUP_STATE = `
SELECT d.name,
       d.database_id,
       d.source_database_id,
       d.state_desc,
       d.recovery_model_desc,
       d.is_read_only,
       CONVERT(char(36), drs.family_guid) AS family_guid,
       CONVERT(char(36), drs.recovery_fork_guid) AS recovery_fork_guid,
       CAST(drs.last_log_backup_lsn AS varchar(25)) AS last_log_backup_lsn,
       CAST(mf.differential_base_lsn AS varchar(25)) AS differential_base_lsn,
       CONVERT(char(36), mf.differential_base_guid) AS differential_base_guid,
       CONVERT(varchar(172), d.owner_sid, 1) AS owner_sid,
       SUSER_SNAME(d.owner_sid) AS owner_name,
       CONVERT(varchar(172), SUSER_SID(), 1) AS service_login_sid
FROM sys.databases AS d
LEFT JOIN sys.database_recovery_status AS drs ON drs.database_id=d.database_id
LEFT JOIN sys.master_files AS mf ON mf.database_id=d.database_id AND mf.file_id=1
WHERE d.name=@db;`;

const BACKUPSET_COLUMNS = `
       bs.backup_set_id,
       CONVERT(char(36), bs.backup_set_uuid) AS backup_set_uuid,
       bs.type,
       bs.database_name,
       bs.description,
       bs.is_copy_only,
       bs.has_backup_checksums,
       bs.is_damaged,
       CAST(ISNULL(bs.compressed_backup_size, bs.backup_size) AS bigint) AS file_size, -- bytes on disk, compressed or not
       CAST(bs.first_lsn AS varchar(25)) AS first_lsn,
       CAST(bs.last_lsn AS varchar(25)) AS last_lsn,
       CAST(bs.checkpoint_lsn AS varchar(25)) AS checkpoint_lsn,
       CAST(bs.database_backup_lsn AS varchar(25)) AS database_backup_lsn,
       CAST(bs.differential_base_lsn AS varchar(25)) AS differential_base_lsn,
       CONVERT(char(36), bs.differential_base_guid) AS differential_base_guid,
       CONVERT(char(36), bs.family_guid) AS family_guid,
       CONVERT(char(36), bs.first_recovery_fork_guid) AS first_recovery_fork_guid,
       CONVERT(char(36), bs.last_recovery_fork_guid) AS last_recovery_fork_guid,
       CAST(bs.fork_point_lsn AS varchar(25)) AS fork_point_lsn,
       ${utc('bs.backup_start_date')} AS backup_start,
       ${utc('bs.backup_finish_date')} AS backup_finish,
       bmf.physical_device_name,
       bmf.device_type`;

// The backup set written to a given file (newest first, in case of reuse).
export const BACKUPSET_BY_PATH = `
SELECT TOP (1) ${BACKUPSET_COLUMNS}
FROM msdb.dbo.backupset AS bs
INNER JOIN msdb.dbo.backupmediafamily AS bmf ON bmf.media_set_id=bs.media_set_id
WHERE bs.database_name=@db
  AND bmf.physical_device_name=@path
ORDER BY bs.backup_set_id DESC;`;

// Every backup of a database (identified by family_guid, because msdb keeps
// history of dropped databases with the same name) finished after @since_utc.
export const BACKUPSETS_SINCE = `
SELECT ${BACKUPSET_COLUMNS}
FROM msdb.dbo.backupset AS bs
INNER JOIN msdb.dbo.backupmediafamily AS bmf ON bmf.media_set_id=bs.media_set_id
WHERE bs.database_name=@db
  AND bs.family_guid=@family_guid
  AND bs.backup_finish_date>=DATEADD(minute, DATEDIFF(minute, SYSUTCDATETIME(), SYSDATETIME()), @since_utc)
ORDER BY bs.backup_set_id;`;

// The newest FULL, DIFF and LOG backup of each database on the server, taken
// by any tool (for databases Mostly-On does not manage), per family_guid: msdb
// keeps the history of dropped databases with the same name, and the caller
// keeps the database as it is now (the family_guid of the health check; not
// joined here, as reading sys.database_recovery_status is slow). A backup to
// the NUL device only empties the log: nothing can be restored from it, so it
// does not count.
export const LATEST_BACKUPS = `
WITH newest AS (
    SELECT bs.database_name,
           bs.family_guid,
           bs.type,
           bs.backup_finish_date,
           bs.media_set_id,
           ROW_NUMBER() OVER (PARTITION BY bs.database_name, bs.family_guid, bs.type ORDER BY bs.backup_finish_date DESC, bs.backup_set_id DESC) AS rn
    FROM msdb.dbo.backupset AS bs
    WHERE bs.type IN ('D', 'I', 'L')
      AND bs.backup_finish_date IS NOT NULL
      AND NOT EXISTS (
          SELECT NULL
          FROM msdb.dbo.backupmediafamily AS nul
          WHERE nul.media_set_id=bs.media_set_id
            AND UPPER(nul.physical_device_name) IN (N'NUL', N'NUL:')))

SELECT n.database_name,
       CONVERT(char(36), n.family_guid) AS family_guid,
       n.type,
       ${utc('n.backup_finish_date')} AS backup_finish,
       bmf.physical_device_name
FROM newest AS n
LEFT JOIN msdb.dbo.backupmediafamily AS bmf ON bmf.media_set_id=n.media_set_id AND bmf.family_sequence_number=1 AND bmf.mirror=0
WHERE n.rn=1
ORDER BY n.database_name, n.type;`;

// --- shipping and restore ---------------------------------------------------

// Live restore state of one database on a secondary. redo_start_lsn is the
// next LSN the database needs; it is exact both in RESTORING and in STANDBY.
// The newest msdb restorehistory entry is returned as a cross-check and as a
// fallback position.
export const DB_RESTORE_STATE = `
SELECT d.name,
       d.state_desc,
       d.is_in_standby,
       d.user_access_desc,
       CONVERT(char(36), drs.family_guid) AS family_guid,
       CONVERT(char(36), drs.recovery_fork_guid) AS recovery_fork_guid,
       CAST(drs.fork_point_lsn AS varchar(25)) AS fork_point_lsn,
       CAST(drs.last_log_backup_lsn AS varchar(25)) AS last_log_backup_lsn,
       CAST(mf.redo_start_lsn AS varchar(25)) AS redo_start_lsn,
       CONVERT(char(36), mf.redo_start_fork_guid) AS redo_start_fork_guid,
       CONVERT(char(36), lr.backup_set_uuid) AS last_restore_uuid,
       CAST(lr.last_lsn AS varchar(25)) AS last_restore_lsn,
       ${utc('lr.restore_date')} AS last_restore_at
FROM sys.databases AS d
LEFT JOIN sys.database_recovery_status AS drs ON drs.database_id=d.database_id
LEFT JOIN sys.master_files AS mf ON mf.database_id=d.database_id AND mf.file_id=1
OUTER APPLY (
    SELECT TOP (1) bs.backup_set_uuid, bs.last_lsn, rh.restore_date
    FROM msdb.dbo.restorehistory AS rh
    INNER JOIN msdb.dbo.backupset AS bs ON bs.backup_set_id=rh.backup_set_id
    WHERE rh.destination_database_name=d.name
    ORDER BY rh.restore_history_id DESC
    ) AS lr
WHERE d.name=@db;`;

// Is the server ready for Mostly-On? Helper procedure version (NULL if they
// are missing), whether they are all still signed (create_folder and
// delete_backup_file are counted apart, in files_signed: they have their own
// certificate, and only with SHARE_ACCESS=sql), and the permissions the
// login needs, and the folders the setup script was last run with. Runs as the
// login Mostly-On uses.
export const HELPER_STATUS = `
DECLARE @version int=NULL, @setup nvarchar(max)=NULL;
IF (OBJECT_ID(N'master.mostly_on.helper_version', N'FN') IS NOT NULL)
    EXEC sys.sp_executesql N'SELECT @v=master.mostly_on.helper_version();', N'@v int OUTPUT', @v=@version OUTPUT;
IF (OBJECT_ID(N'master.mostly_on.setup_values', N'FN') IS NOT NULL)
    EXEC sys.sp_executesql N'SELECT @s=master.mostly_on.setup_values();', N'@s nvarchar(max) OUTPUT', @s=@setup OUTPUT;

SELECT @version AS helper_version,
       JSON_VALUE(@setup, N'$.backup_root') AS setup_backup_root,
       JSON_VALUE(@setup, N'$.standby_root') AS setup_standby_root,
       (SELECT COUNT(*)
        FROM master.sys.procedures AS p
        WHERE p.schema_id=SCHEMA_ID(N'mostly_on')
          AND p.name NOT IN (N'create_folder', N'delete_backup_file')) AS procedures,
       (SELECT COUNT(*)
        FROM master.sys.procedures AS p
        INNER JOIN master.sys.crypt_properties AS cp ON cp.major_id=p.object_id
        WHERE p.schema_id=SCHEMA_ID(N'mostly_on')
          AND p.name NOT IN (N'create_folder', N'delete_backup_file')) AS signed_procedures,
       (SELECT COUNT(*)
        FROM master.sys.procedures AS p
        INNER JOIN master.sys.crypt_properties AS cp ON cp.major_id=p.object_id
        INNER JOIN master.sys.certificates AS c ON c.thumbprint=cp.thumbprint
        WHERE p.schema_id=SCHEMA_ID(N'mostly_on')
          AND p.name IN (N'create_folder', N'delete_backup_file')
          AND c.name=N'mostly_on_files') AS files_signed,
       -- Not IS_SRVROLEMEMBER(N'sysadmin', N'mostly_on_files'): for a caller outside sysadmin it
       -- returns NULL. The catalog views show the membership with VIEW ANY DEFINITION.
       CASE WHEN EXISTS (SELECT NULL
                         FROM master.sys.server_role_members AS rm
                         INNER JOIN master.sys.server_principals AS r ON r.principal_id=rm.role_principal_id
                         INNER JOIN master.sys.server_principals AS m ON m.principal_id=rm.member_principal_id
                         WHERE r.name=N'sysadmin'
                           AND m.name=N'mostly_on_files') THEN 1 ELSE 0 END AS files_signer_sysadmin,
       HAS_PERMS_BY_NAME(N'master.mostly_on.take_backup', N'OBJECT', N'EXECUTE') AS can_execute,
       HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW SERVER STATE') AS view_server_state,
       HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW ANY DEFINITION') AS view_any_definition,
       HAS_PERMS_BY_NAME(N'msdb.dbo.backupset', N'OBJECT', N'SELECT') AS read_msdb,
       IS_SRVROLEMEMBER(N'sysadmin') AS is_sysadmin,
       SUSER_SNAME() AS login_name;`;
