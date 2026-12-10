/*
    Mostly-On helper procedures, version 10.

    Mostly-On never needs a sysadmin login. Everything that needs high privileges
    (BACKUP, RESTORE, ALTER DATABASE, KILL) happens inside the procedures in the
    [mostly_on] schema of master. They are signed with a certificate whose login
    holds CONTROL SERVER and dbcreator; the login Mostly-On uses only gets
    EXECUTE on them, plus read access to server state and backup history.

    The procedures back up master, model and msdb, but never restore or change
    them, and never touch tempdb. They only read or write backup files under the
    shared backup folder given below. They drop a database only when it is a
    copy nobody can write to (RESTORING or STANDBY), or a test copy that they
    restored themselves.

    Test restores: DBCC CHECKDB needs db_owner, which a signature cannot give.
    So test copies are owned by mostly_on_test_owner, a disabled login with no
    server roles that this script creates, and check_integrity runs CHECKDB as
    that login, only on a test copy.

    The shared backup folder itself is reached through SQL Server too, so the
    Mostly-On container does not need it mounted (SHARE_ACCESS=sql):
      * file_info, list_folder and share_check read it with sys.dm_os_file_exists
        and sys.dm_os_enumerate_filesystem (VIEW SERVER STATE is enough);
      * create_folder and delete_backup_file need xp_create_subdir and
        xp_delete_file, which SQL Server only runs for members of sysadmin, even
        inside a signed procedure. These two, and only these two, are signed with a
        second certificate, mostly_on_files, whose login is a member of sysadmin.
        They take a path relative to the shared backup folder in the exact form
        Mostly-On uses (<folder>/<FULL|DIFF|LOG|DIVERGED>[/<file>.bak|.trn]),
        with a fixed set of characters, build the full path themselves, and call
        no other module and no dynamic SQL. xp_delete_file also refuses any file
        that is not a SQL Server backup.
      * The free space of the shared backup folder is not read this way.
        Backups that fail because it is full raise an alert.

    How to run it:
      * As a member of sysadmin, on every SQL Server that Mostly-On manages.
      * Create the login Mostly-On uses first (CREATE LOGIN ...).
      * Run it again whenever Mostly-On says the setup is out of date. Running it
        again is always safe.

    Mostly-On's Servers page offers this script with the values below filled in.
    To run the template with sqlcmd instead:
      sqlcmd -S <server> -E -b -i mostly-on-helpers.sql -v ServiceLogin="mostly_on"
             BackupRoot="/var/opt/mssql/backup" StandbyRoot="default" FallbackOwner="sa"
      (StandbyRoot "default" means the server's default data folder.)
*/
SET NOCOUNT ON;
SET XACT_ABORT ON;
USE master;
GO

-- Stops here (every following batch is skipped) if a precondition fails.
IF (IS_SRVROLEMEMBER(N'sysadmin')!=1) BEGIN;
    RAISERROR(N'Run this script as a member of the sysadmin server role.', 16, 1);
    SET NOEXEC ON;
END;
IF (SUSER_ID(N'$(ServiceLogin)') IS NULL) BEGIN;
    RAISERROR(N'The login $(ServiceLogin) does not exist. Create it first (CREATE LOGIN), then run this script again.', 16, 1);
    SET NOEXEC ON;
END;
IF (SUSER_SID(ISNULL(NULLIF(N'$(FallbackOwner)', N''), N'sa'))=SUSER_SID(N'$(ServiceLogin)') AND IS_SRVROLEMEMBER(N'sysadmin', N'$(ServiceLogin)')=0) BEGIN;
    RAISERROR(N'FallbackOwner must be another login than $(ServiceLogin): a login that owns a database can read all its data.', 16, 1);
    SET NOEXEC ON;
END;
IF (N'$(BackupRoot)' NOT LIKE N'/%' AND N'$(BackupRoot)' NOT LIKE N'[A-Za-z]:\%' AND N'$(BackupRoot)' NOT LIKE N'\\%') BEGIN;
    RAISERROR(N'BackupRoot must be an absolute path, as this SQL Server sees the shared backup folder.', 16, 1);
    SET NOEXEC ON;
END;
GO

IF (SCHEMA_ID(N'mostly_on') IS NULL) EXEC(N'CREATE SCHEMA mostly_on AUTHORIZATION dbo;');
GO

-- Start clean: dropping the old procedures also removes their signatures, so the
-- previous certificate (and its login) can go.
DECLARE @drop nvarchar(max);

SELECT @drop=STRING_AGG(CAST(N'DROP '+CASE o.type WHEN 'P' THEN N'PROCEDURE' ELSE N'FUNCTION' END+N' mostly_on.'+QUOTENAME(o.name)+N';' AS nvarchar(max)), N'')
FROM sys.objects AS o
WHERE o.schema_id=SCHEMA_ID(N'mostly_on')
  AND o.type IN ('P', 'FN');

IF (@drop IS NOT NULL) EXECUTE sys.sp_executesql @drop;
IF (SUSER_ID(N'mostly_on_signing') IS NOT NULL) DROP LOGIN mostly_on_signing;
IF (CERT_ID(N'mostly_on_signing') IS NOT NULL) DROP CERTIFICATE mostly_on_signing;
IF (SUSER_ID(N'mostly_on_files') IS NOT NULL) DROP LOGIN mostly_on_files;
IF (CERT_ID(N'mostly_on_files') IS NOT NULL) DROP CERTIFICATE mostly_on_files;
GO

IF (OBJECT_ID(N'mostly_on.settings', N'U') IS NULL)
CREATE TABLE mostly_on.settings (
    id                  tinyint NOT NULL CONSTRAINT DF_settings_id DEFAULT (1),
    backup_root         nvarchar(400) NOT NULL,                  -- the shared backup folder, as this SQL Server sees it
    standby_root        nvarchar(400) NULL,                      -- undo files of readable copies (NULL = default data folder)
    fallback_owner      sysname NOT NULL,                        -- owner of a recovered database when its own owner has no login here
    CONSTRAINT PK_settings PRIMARY KEY CLUSTERED (id),
    CONSTRAINT CK_settings_single_row CHECK (id=1)
);
GO

-- Databases recover gave to the fallback owner because their own owner had no
-- login here. Only recover writes it; it may give these back to their owner later.
IF (OBJECT_ID(N'mostly_on.stand_in_owners', N'U') IS NULL)
CREATE TABLE mostly_on.stand_in_owners (
    database_name       sysname NOT NULL,
    family_guid         uniqueidentifier NOT NULL,               -- tells the database apart from a later one of the same name
    CONSTRAINT PK_stand_in_owners PRIMARY KEY CLUSTERED ([database_name], family_guid)
);
GO

-- Test copies restore_database created (@test_copy=1). Only these may be
-- checked with CHECKDB or dropped while online; database_id and create_date
-- tell the copy apart from a later database of the same name.
IF (OBJECT_ID(N'mostly_on.test_copies', N'U') IS NULL)
CREATE TABLE mostly_on.test_copies (
    database_name       sysname NOT NULL,
    database_id         int NOT NULL,
    create_date         datetime2(3) NOT NULL,
    CONSTRAINT PK_test_copies PRIMARY KEY CLUSTERED ([database_name])
);
GO

-- The owner of test copies. check_integrity runs DBCC CHECKDB as this login.
-- It is disabled, has no server roles, and nobody knows its password.
IF (SUSER_ID(N'mostly_on_test_owner') IS NULL) BEGIN;
    DECLARE @password nvarchar(128)=CONVERT(nvarchar(36), NEWID())+N'-To!'+CONVERT(nvarchar(36), NEWID());
    DECLARE @sql nvarchar(max)=N'CREATE LOGIN mostly_on_test_owner WITH PASSWORD='+QUOTENAME(@password, N'''')+N';';
    EXECUTE sys.sp_executesql @sql;
END;
ALTER LOGIN mostly_on_test_owner DISABLE;
GO

MERGE mostly_on.settings AS s
USING (VALUES (1, N'$(BackupRoot)', NULLIF(NULLIF(N'$(StandbyRoot)', N''), N'default'), ISNULL(NULLIF(N'$(FallbackOwner)', N''), N'sa'))) AS v (id, backup_root, standby_root, fallback_owner)
ON s.id=v.id
WHEN MATCHED THEN UPDATE SET s.backup_root=v.backup_root, s.standby_root=v.standby_root, s.fallback_owner=v.fallback_owner
WHEN NOT MATCHED THEN INSERT (id, backup_root, standby_root, fallback_owner) VALUES (v.id, v.backup_root, v.standby_root, v.fallback_owner);
GO

-- --- helpers (no privileges of their own) ------------------------------------

CREATE FUNCTION mostly_on.helper_version()
RETURNS int
AS
BEGIN;
    RETURN 10;
END;
GO

-- 1 if @db is a test copy restore_database created, and still the same database.
CREATE FUNCTION mostly_on.is_test_copy(@db sysname)
RETURNS bit
AS
BEGIN;
    IF (EXISTS (SELECT NULL
                FROM mostly_on.test_copies AS tc
                INNER JOIN sys.databases AS d ON d.name=tc.database_name
                WHERE tc.database_name=@db
                  AND d.database_id=tc.database_id
                  AND CONVERT(datetime2(3), d.create_date)=tc.create_date)) RETURN 1;
    RETURN 0;
END;
GO

-- The folders this script was last run with, as JSON, so Mostly-On can tell
-- when they no longer match its own settings for this server.
CREATE FUNCTION mostly_on.setup_values()
RETURNS nvarchar(max)
AS
BEGIN;
    RETURN (
        SELECT s.backup_root, s.standby_root
        FROM mostly_on.settings AS s
        FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES
    );
END;
GO

-- COMPRESSION where this server can create compressed backups (Enterprise,
-- Standard and Developer, not Express or Web), else NO_COMPRESSION. Every
-- edition can restore compressed backups, so one backup chain can mix both,
-- for example after a failover between a Standard and an Express server. The
-- server's "backup compression algorithm" setting applies.
CREATE FUNCTION mostly_on.backup_compression()
RETURNS nvarchar(14)
AS
BEGIN;
    -- EngineEdition 2: Standard or Web. 3: Enterprise, Developer or Evaluation.
    IF (CONVERT(int, SERVERPROPERTY(N'EngineEdition')) IN (2, 3) AND CONVERT(nvarchar(128), SERVERPROPERTY(N'Edition')) NOT LIKE N'Web%') RETURN N'COMPRESSION';
    RETURN N'NO_COMPRESSION';
END;
GO

-- 1 if @path is under @root (either path separator), else 0.
CREATE FUNCTION mostly_on.is_under(@path nvarchar(400), @root nvarchar(400))
RETURNS bit
AS
BEGIN;
    DECLARE @r nvarchar(400)=@root;
    IF (@path IS NULL OR @r IS NULL OR @r=N'') RETURN 0;
    WHILE (RIGHT(@r, 1) IN (N'/', N'\') AND LEN(@r)>1) SET @r=LEFT(@r, LEN(@r)-1);
    IF (LEFT(@path, LEN(@r))=@r AND SUBSTRING(@path, LEN(@r)+1, 1) IN (N'/', N'\')) RETURN 1;
    RETURN 0;
END;
GO

-- The full path, under the shared backup folder, of a path relative to it in
-- the form Mostly-On uses, or NULL for any other form:
--   @kind 'folder': <folder>/<FULL|DIFF|LOG|DIVERGED>
--   @kind 'file':   <folder>/<type>/<name>.trn for LOG, .bak for the others
--   @kind 'root':   the shared backup folder itself (@rel is ignored)
-- Only the characters of Mostly-On's file names are allowed (A-Z a-z 0-9 _ . ~ @ -),
-- so there is no "..", drive letter, UNC path, ":" or wildcard. The separator is
-- the one of the folder (/ on Linux, \ on Windows). Used by the read-only
-- procedures; create_folder and delete_backup_file repeat these checks inline.
CREATE FUNCTION mostly_on.share_path(@rel nvarchar(400), @kind varchar(10))
RETURNS nvarchar(400)
AS
BEGIN;
    DECLARE @root nvarchar(400)=(SELECT s.backup_root FROM mostly_on.settings AS s);
    DECLARE @sep nchar(1)=CASE WHEN LEFT(@root, 1)=N'/' THEN N'/' ELSE N'\' END;
    WHILE (RIGHT(@root, 1) IN (N'/', N'\') AND LEN(@root)>1) SET @root=LEFT(@root, LEN(@root)-1);
    IF (@kind='root') RETURN CASE WHEN @root LIKE N'[A-Za-z]:' THEN @root+N'\' ELSE @root END;

    DECLARE @r nvarchar(400)=ISNULL(@rel, N'');
    DECLARE @s1 int=CHARINDEX(N'/', @r);
    DECLARE @s2 int=CASE WHEN @s1>0 THEN CHARINDEX(N'/', @r, @s1+1) ELSE 0 END;
    DECLARE @folder nvarchar(400), @type nvarchar(400), @name nvarchar(400);

    IF (@kind='folder' AND @s1>1 AND @s2=0)
        SELECT @folder=LEFT(@r, @s1-1), @type=SUBSTRING(@r, @s1+1, 400);
    IF (@kind='file' AND @s1>1 AND @s2>@s1+1 AND CHARINDEX(N'/', @r, @s2+1)=0)
        SELECT @folder=LEFT(@r, @s1-1), @type=SUBSTRING(@r, @s1+1, @s2-@s1-1), @name=SUBSTRING(@r, @s2+1, 400);

    IF (@folder IS NULL
        OR @r COLLATE Latin1_General_BIN2 LIKE N'%[^A-Za-z0-9_.~@/-]%'
        OR CHARINDEX(N'..', @r)>0
        OR LEFT(@folder, 1)=N'.'
        OR @type COLLATE Latin1_General_BIN2 NOT IN (N'FULL', N'DIFF', N'LOG', N'DIVERGED')
        OR (@kind='file' AND (LEFT(@name, 1)=N'.' OR LEN(@name)<5
            OR RIGHT(@name, 4) COLLATE Latin1_General_BIN2!=CASE @type WHEN N'LOG' THEN N'.trn' ELSE N'.bak' END)))
        RETURN NULL;

    DECLARE @path nvarchar(800)=CASE WHEN @root=N'/' THEN N'' ELSE @root END+@sep+@folder+@sep+@type+ISNULL(@sep+@name, N'');
    IF (LEN(@path)>400) RETURN NULL;
    RETURN @path;
END;
GO

-- Throws unless @path is a file Mostly-On may use: a backup file under the
-- backup root, an undo file of a readable copy, or a database file in this
-- server's default data or log folder.
CREATE PROCEDURE mostly_on.check_path
    @path               nvarchar(400),
    @kind               varchar(10)
AS

SET NOCOUNT ON;
DECLARE @ok bit=0;

IF (@path IS NULL OR CHARINDEX(N'..', @path)>0 OR CHARINDEX(NCHAR(0), @path)>0)
    THROW 50010, N'Mostly-On refused a file path: it is empty or contains "..".', 1;

IF (@kind='backup')
    SELECT @ok=mostly_on.is_under(@path, s.backup_root)
    FROM mostly_on.settings AS s
    WHERE RIGHT(@path, 4) IN (N'.bak', N'.trn');

IF (@kind='undo')
    SELECT @ok=mostly_on.is_under(@path, ISNULL(s.standby_root, CONVERT(nvarchar(400), SERVERPROPERTY(N'InstanceDefaultDataPath'))))
    FROM mostly_on.settings AS s
    WHERE RIGHT(@path, 4)=N'.tuf';

IF (@kind='data')
    SET @ok=CASE WHEN mostly_on.is_under(@path, CONVERT(nvarchar(400), SERVERPROPERTY(N'InstanceDefaultDataPath')))=1
                   OR mostly_on.is_under(@path, CONVERT(nvarchar(400), SERVERPROPERTY(N'InstanceDefaultLogPath')))=1 THEN 1 ELSE 0 END;

IF (@ok=0) BEGIN;
    DECLARE @message nvarchar(2048)=N'Mostly-On refused the path '+@path+N': it is outside the folders Mostly-On may use ('+@kind+N'). '
        +N'If the shared backup folder moved, run the setup script again with the new path.';
    THROW 50011, @message, 1;
END;
GO

-- Throws for tempdb, for the other system databases unless @backup=1 (they are
-- backed up, but never restored or changed), and (with @must_exist=1) for
-- databases that do not exist.
CREATE PROCEDURE mostly_on.check_database
    @db                 sysname,
    @must_exist         bit=1,
    @backup             bit=0
AS

SET NOCOUNT ON;

IF (@db IS NULL OR @db=N'tempdb' OR DB_ID(@db)=2)
    THROW 50001, N'Mostly-On never touches tempdb.', 1;

IF (@backup=0 AND (@db IN (N'master', N'model', N'msdb') OR DB_ID(@db) BETWEEN 1 AND 4))
    THROW 50001, N'Mostly-On only backs up system databases (master, model, msdb); it never restores or changes them.', 1;

IF (@must_exist=1 AND DB_ID(@db) IS NULL) BEGIN;
    DECLARE @message nvarchar(2048)=N'Database '+@db+N' does not exist on this server.';
    THROW 50002, @message, 1;
END;

GO

-- --- privileged actions (signed) --------------------------------------------------
-- No TRY/CATCH around BACKUP and RESTORE: SQL Server's own error numbers
-- (3101, 3201, 4305, 4326, 4330 ...) must reach Mostly-On unchanged.

-- FULL, DIFF or LOG backup, always CHECKSUM + INIT, and compressed where this
-- server can (mostly_on.backup_compression()).
-- @copy_only makes a FULL that does not affect the backup chain (safety backups).
CREATE PROCEDURE mostly_on.take_backup
    @db                 sysname,
    @type               varchar(4),
    @path               nvarchar(400),
    @name               nvarchar(128),
    @description        nvarchar(255),
    @copy_only          bit=0,
    @continue_after_error bit=0
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db, @backup=1;
EXECUTE mostly_on.check_path @path=@path, @kind='backup';

IF (DB_ID(@db)=1 AND @type!='FULL')
    THROW 50022, N'SQL Server only allows full backups of master.', 1;
IF (@type NOT IN ('FULL', 'DIFF', 'LOG'))
    THROW 50020, N'Unknown backup type.', 1;

-- Only fixed keywords go into the statement; @db, @path, @name and @description
-- stay parameters. COPY_ONLY and CONTINUE_AFTER_ERROR only apply to a FULL.
DECLARE @sql nvarchar(max)=
    CASE WHEN @type='LOG' THEN N'BACKUP LOG @db' ELSE N'BACKUP DATABASE @db' END
    +N' TO DISK=@path WITH '
    +CASE WHEN @type='DIFF' THEN N'DIFFERENTIAL, ' ELSE N'' END
    +CASE WHEN @type='FULL' AND @copy_only=1 THEN N'COPY_ONLY, ' ELSE N'' END
    +CASE WHEN @type='FULL' AND @copy_only=1 AND @continue_after_error=1 THEN N'CONTINUE_AFTER_ERROR, ' ELSE N'' END
    +N'CHECKSUM, INIT, '+mostly_on.backup_compression()+N', NAME=@name, DESCRIPTION=@description, STATS=10;';

EXECUTE sys.sp_executesql @sql, N'@db sysname, @path nvarchar(400), @name nvarchar(128), @description nvarchar(255)', @db=@db, @path=@path, @name=@name, @description=@description;

GO

-- The tail-log backup of a failover. 'planned': disconnect everyone
-- (SINGLE_USER), then BACKUP LOG WITH NORECOVERY, leaving the old primary
-- waiting to become a secondary. 'forced': best effort on a damaged primary.
-- Compressed where this server can (mostly_on.backup_compression()).
CREATE PROCEDURE mostly_on.tail_log
    @db                 sysname,
    @path               nvarchar(400),
    @name               nvarchar(128),
    @description        nvarchar(255),
    @mode               varchar(8),
    @continue_after_error bit=0
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;
EXECUTE mostly_on.check_path @path=@path, @kind='backup';

IF (@mode NOT IN ('planned', 'forced'))
    THROW 50021, N'Unknown tail-log mode.', 1;

IF (@mode='planned') BEGIN;
    DECLARE @sql nvarchar(max)=N'ALTER DATABASE '+QUOTENAME(@db)+N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE;';
    EXECUTE sys.sp_executesql @sql;
END;

-- Only fixed keywords go into the statement; @db, @path, @name and @description
-- stay parameters. CONTINUE_AFTER_ERROR only applies to a forced one.
DECLARE @backup nvarchar(max)=
    N'BACKUP LOG @db TO DISK=@path WITH '
    +CASE WHEN @mode='forced' THEN N'NO_TRUNCATE, ' ELSE N'' END
    +N'NORECOVERY, '
    +CASE WHEN @mode='forced' AND @continue_after_error=1 THEN N'CONTINUE_AFTER_ERROR, ' ELSE N'' END
    +N'CHECKSUM, INIT, '+mostly_on.backup_compression()+N', NAME=@name, DESCRIPTION=@description, STATS=10;';

EXECUTE sys.sp_executesql @backup, N'@db sysname, @path nvarchar(400), @name nvarchar(128), @description nvarchar(255)', @db=@db, @path=@path, @name=@name, @description=@description;

GO

-- RESTORE DATABASE of a FULL or DIFF, always WITH NORECOVERY. @moves is a JSON
-- array of {"from": logical file name, "to": path}; targets must be in this
-- server's default data or log folder.
-- @test_copy (a FULL restored as a new database for a test restore, so only
-- with @must_not_exist): records the new database in mostly_on.test_copies.
CREATE PROCEDURE mostly_on.restore_database
    @db                 sysname,
    @path               nvarchar(400),
    @moves              nvarchar(max)=NULL,
    @replace            bit=0,
    @must_not_exist     bit=0,
    @test_copy          bit=0
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db, @must_exist=0;

IF (@test_copy=1 AND (@must_not_exist=0 OR @replace=1))
    THROW 50060, N'A test copy is always restored as a new database.', 1;

-- A copy restored under a new name never replaces a database that is already there.
IF (@must_not_exist=1 AND DB_ID(@db) IS NOT NULL) BEGIN;
    DECLARE @exists nvarchar(2048)=N'A database named '+@db+N' already exists on this server; choose another name.';
    THROW 50003, @exists, 1;
END;

EXECUTE mostly_on.check_path @path=@path, @kind='backup';

DECLARE @moves_table TABLE (
    logical_name        sysname NOT NULL,
    physical_name       nvarchar(400) NOT NULL,
    PRIMARY KEY CLUSTERED (logical_name)
);

INSERT INTO @moves_table (logical_name, physical_name)
SELECT m.logical_name, m.physical_name
FROM OPENJSON(ISNULL(@moves, N'[]')) WITH (logical_name sysname N'$.from', physical_name nvarchar(400) N'$.to') AS m;

DECLARE @target nvarchar(400);
DECLARE targets CURSOR LOCAL FAST_FORWARD FOR SELECT m.physical_name FROM @moves_table AS m;
OPEN targets;
FETCH NEXT FROM targets INTO @target;
WHILE (@@FETCH_STATUS=0) BEGIN;
    EXECUTE mostly_on.check_path @path=@target, @kind='data';
    FETCH NEXT FROM targets INTO @target;
END;
CLOSE targets;
DEALLOCATE targets;

-- Overwriting a database (a rollback of a readable copy): its readers go first.
IF (@replace=1) BEGIN;
    DECLARE @kill nvarchar(max);

    SELECT @kill=STRING_AGG(CAST(N'KILL '+CONVERT(nvarchar(11), s.session_id)+N';' AS nvarchar(max)), N'')
    FROM sys.dm_exec_sessions AS s
    WHERE s.database_id=DB_ID(@db)
      AND s.session_id!=@@SPID;

    IF (@kill IS NOT NULL) EXECUTE sys.sp_executesql @kill;
END;

-- MOVE clauses as escaped N'...' literals; @db and @path stay parameters.
DECLARE @move nvarchar(max);

SELECT @move=STRING_AGG(CAST(N', MOVE N'''+REPLACE(m.logical_name, N'''', N'''''')+N''' TO N'''+REPLACE(m.physical_name, N'''', N'''''')+N'''' AS nvarchar(max)), N'')
FROM @moves_table AS m;

DECLARE @sql nvarchar(max)=
    N'RESTORE DATABASE @db FROM DISK=@path WITH NORECOVERY, CHECKSUM, STATS=10'
    +CASE WHEN @replace=1 THEN N', REPLACE' ELSE N'' END
    +ISNULL(@move, N'')+N';';

EXECUTE sys.sp_executesql @sql, N'@db sysname, @path nvarchar(400)', @db=@db, @path=@path;

IF (@test_copy=1) BEGIN;
    -- Rows of copies dropped by hand; one with this name is stale too, as the database did not exist before.
    DELETE tc
    FROM mostly_on.test_copies AS tc
    WHERE tc.database_name=@db
       OR NOT EXISTS (SELECT NULL FROM sys.databases AS d WHERE d.name=tc.database_name);

    INSERT INTO mostly_on.test_copies (database_name, database_id, create_date)
    SELECT d.name, d.database_id, CONVERT(datetime2(3), d.create_date)
    FROM sys.databases AS d
    WHERE d.name=@db;
END;

GO

-- RESTORE LOG WITH NORECOVERY, or STANDBY (readable copy) when @undo is given.
-- Anyone using a readable copy is disconnected first.
-- @stop_at (point-in-time restore, always NORECOVERY): stop at that point in time, in
-- the local time of the server that wrote the log. STOPAT takes a string, not
-- a datetime2 variable.
CREATE PROCEDURE mostly_on.restore_log
    @db                 sysname,
    @path               nvarchar(400),
    @undo               nvarchar(400)=NULL,
    @stop_at            datetime2(3)=NULL
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;
EXECUTE mostly_on.check_path @path=@path, @kind='backup';

IF (@undo IS NOT NULL)
    EXECUTE mostly_on.check_path @path=@undo, @kind='undo';

IF (@undo IS NOT NULL AND @stop_at IS NOT NULL)
    THROW 50004, N'A point-in-time restore cannot leave a readable (STANDBY) copy.', 1;

DECLARE @kill nvarchar(max);

SELECT @kill=STRING_AGG(CAST(N'KILL '+CONVERT(nvarchar(11), s.session_id)+N';' AS nvarchar(max)), N'')
FROM sys.dm_exec_sessions AS s
WHERE s.database_id=DB_ID(@db)
  AND s.session_id!=@@SPID;

IF (@kill IS NOT NULL) EXECUTE sys.sp_executesql @kill;

DECLARE @stop nvarchar(30)=CONVERT(nvarchar(30), @stop_at, 126);

IF (@stop IS NOT NULL)
    RESTORE LOG @db FROM DISK=@path WITH NORECOVERY, STOPAT=@stop, CHECKSUM;
ELSE IF (@undo IS NULL)
    RESTORE LOG @db FROM DISK=@path WITH NORECOVERY, CHECKSUM;
ELSE
    RESTORE LOG @db FROM DISK=@path WITH STANDBY=@undo, CHECKSUM;
GO

-- Brings a copy online at failover, or when a secondary is removed: RESTORE
-- WITH RECOVERY (if it is still restoring, or read-only in STANDBY: its
-- readers are disconnected first), MULTI_USER, then the owner. A database created by RESTORE is
-- owned by the login that ran it, i.e. Mostly-On's. Only such a database, or
-- one this procedure earlier gave to the fallback owner as a stand-in (and
-- that still has it), gets a new owner: the database's own owner if that
-- login exists here (matched by SID, then by name), else the fallback owner.
-- Any other database keeps its owner, and Mostly-On's login never becomes the
-- owner, so this procedure cannot give Mostly-On access to any data.
-- Returns the owner and how it was chosen.

CREATE PROCEDURE mostly_on.recover
    @db                 sysname,
    @owner_sid          varbinary(85)=NULL,
    @owner_name         sysname=NULL
AS

DECLARE @sql nvarchar(max);
SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;


IF (EXISTS (SELECT NULL FROM sys.databases AS d WHERE d.name=@db AND d.is_in_standby=1)) BEGIN;
    DECLARE @kill nvarchar(max);
    SELECT @kill=STRING_AGG(CAST(N'KILL '+CONVERT(nvarchar(11), s.session_id)+N';' AS nvarchar(max)), N'')
    FROM sys.dm_exec_sessions AS s
    WHERE s.database_id=DB_ID(@db)
      AND s.session_id!=@@SPID;

    IF (@kill IS NOT NULL)
        EXECUTE sys.sp_executesql @kill;
END;

IF (EXISTS (SELECT NULL FROM sys.databases AS d WHERE d.name=@db AND (d.state_desc=N'RESTORING' OR d.is_in_standby=1)))
    RESTORE DATABASE @db WITH RECOVERY;

IF ((SELECT d.user_access_desc FROM sys.databases AS d WHERE d.name=@db)!=N'MULTI_USER') BEGIN;
    SET @sql=N'ALTER DATABASE '+QUOTENAME(@db)+N' SET MULTI_USER;';
    EXECUTE sys.sp_executesql @sql;
END;

DECLARE @owner sysname, @matched_by varchar(10), @note nvarchar(2048);
DECLARE @family uniqueidentifier=(SELECT rs.family_guid FROM sys.database_recovery_status AS rs WHERE rs.database_id=DB_ID(@db));

-- SUSER_SID() is the caller's login: a signature adds permissions, not another identity.
IF (NOT EXISTS (SELECT NULL FROM sys.databases AS d WHERE d.name=@db AND d.owner_sid=SUSER_SID())
    AND NOT EXISTS (SELECT NULL
                    FROM sys.databases AS d
                    INNER JOIN mostly_on.stand_in_owners AS si ON si.database_name=d.name
                    CROSS JOIN mostly_on.settings AS s
                    WHERE d.name=@db
                      AND si.family_guid=@family
                      AND d.owner_sid=SUSER_SID(s.fallback_owner))) BEGIN;
    SELECT @owner=SUSER_SNAME(d.owner_sid), @matched_by='kept'
    FROM sys.databases AS d
    WHERE d.name=@db;

    SELECT @owner AS owner_name, @matched_by AS matched_by, @note AS note;
    RETURN;
END;

-- The login that may not become the owner: the caller, unless it is a sysadmin anyway.
DECLARE @self varbinary(85)=CASE WHEN IS_SRVROLEMEMBER(N'sysadmin')=1 THEN NULL ELSE SUSER_SID() END;

-- Individual logins only: a Windows group cannot own a database.
SELECT @owner=sp.name, @matched_by='sid'
FROM sys.server_principals AS sp
WHERE sp.sid=@owner_sid
  AND sp.type IN ('S', 'U', 'E')
  AND (@self IS NULL OR sp.sid!=@self);

IF (@owner IS NULL)
    SELECT @owner=sp.name, @matched_by='name'
    FROM sys.server_principals AS sp
    WHERE sp.name=@owner_name
      AND sp.type IN ('S', 'U', 'E')
      AND (@self IS NULL OR sp.sid!=@self);

IF (@owner IS NULL)
    SELECT @owner=s.fallback_owner, @matched_by='fallback'
    FROM mostly_on.settings AS s;

BEGIN TRY;
    IF (SUSER_SID(@owner)=@self)
        THROW 50050, N'Mostly-On never makes its own login the owner of a database. Run the setup script again with another FallbackOwner.', 1;
    SET @sql=N'ALTER AUTHORIZATION ON DATABASE::'+QUOTENAME(@db)+N' TO '+QUOTENAME(@owner)+N';';
    EXECUTE sys.sp_executesql @sql;

    DELETE FROM mostly_on.stand_in_owners WHERE database_name=@db;
    IF (@matched_by='fallback' AND @family IS NOT NULL)
        INSERT INTO mostly_on.stand_in_owners (database_name, family_guid) VALUES (@db, @family);
END TRY
BEGIN CATCH;
    -- The database is online either way; the owner is reported, not fatal.
    SET @note=ERROR_MESSAGE();
    SELECT @owner=SUSER_SNAME(d.owner_sid), @matched_by='failed'
    FROM sys.databases AS d
    WHERE d.name=@db;
END CATCH;

SELECT @owner AS owner_name, @matched_by AS matched_by, @note AS note;
GO

-- OFFLINE (no one can write to an out-of-sync copy), ONLINE_RESTRICTED (for a
-- safety backup of an offline copy) or MULTI_USER.
CREATE PROCEDURE mostly_on.set_state
    @db                 sysname,
    @state              varchar(20)
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;

DECLARE @sql nvarchar(max)=CASE @state
    WHEN 'OFFLINE' THEN N'ALTER DATABASE '+QUOTENAME(@db)+N' SET OFFLINE WITH ROLLBACK IMMEDIATE;'
    WHEN 'ONLINE_RESTRICTED' THEN N'ALTER DATABASE '+QUOTENAME(@db)+N' SET ONLINE; ALTER DATABASE '+QUOTENAME(@db)+N' SET RESTRICTED_USER WITH ROLLBACK IMMEDIATE;'
    WHEN 'MULTI_USER' THEN N'ALTER DATABASE '+QUOTENAME(@db)+N' SET MULTI_USER;'
    END;

IF (@sql IS NULL) THROW 50030, N'Unknown database state.', 1;

EXECUTE sys.sp_executesql @sql;

GO

-- Drops a secondary copy: one being removed, or the copy of a database that
-- was dropped on its primary. Only a copy nobody can write to: RESTORING, or
-- read-only in STANDBY. A STANDBY copy's readers are disconnected first.
CREATE PROCEDURE mostly_on.drop_database
    @db                 sysname
AS

SET NOCOUNT ON;
DECLARE @state nvarchar(60), @standby bit;

EXECUTE mostly_on.check_database @db=@db;

SELECT @state=d.state_desc, @standby=d.is_in_standby FROM sys.databases AS d WHERE d.name=@db;
IF (@state!=N'RESTORING' AND @standby=0) BEGIN;
    DECLARE @message nvarchar(2048)=N'Mostly-On only drops a copy nobody can write to (RESTORING or STANDBY), and '+@db+N' is '+@state+N'.';
    THROW 50031, @message, 1;
END;

DECLARE @kill nvarchar(max);
SELECT @kill=STRING_AGG(CAST(N'KILL '+CONVERT(nvarchar(11), s.session_id)+N';' AS nvarchar(max)), N'')
FROM sys.dm_exec_sessions AS s
WHERE s.database_id=DB_ID(@db)
  AND s.session_id!=@@SPID;

IF (@kill IS NOT NULL) EXECUTE sys.sp_executesql @kill;

DECLARE @sql nvarchar(max)=N'DROP DATABASE '+QUOTENAME(@db)+N';';
EXECUTE sys.sp_executesql @sql;

GO

-- --- test restores -----------------------------------------------------------
-- Only for a test copy restore_database created (mostly_on.is_test_copy).

-- Brings a test copy online and gives it to mostly_on_test_owner.
CREATE PROCEDURE mostly_on.recover_test_copy
    @db                 sysname
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;

IF (mostly_on.is_test_copy(@db)=0) BEGIN;
    DECLARE @message nvarchar(2048)=N'Mostly-On only does this with a test copy it restored itself, and '+@db+N' is not one.';
    THROW 50061, @message, 1;
END;

IF (EXISTS (SELECT NULL FROM sys.databases AS d WHERE d.name=@db AND d.state_desc=N'RESTORING'))
    RESTORE DATABASE @db WITH RECOVERY;

DECLARE @sql nvarchar(max)=N'ALTER AUTHORIZATION ON DATABASE::'+QUOTENAME(@db)+N' TO mostly_on_test_owner;';
EXECUTE sys.sp_executesql @sql;

GO

-- DBCC CHECKDB of a test copy, as its owner mostly_on_test_owner (CHECKDB needs
-- db_owner). TABLERESULTS: one row per message; errors have Level 16 or more.
CREATE PROCEDURE mostly_on.check_integrity
    @db                 sysname
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;

IF (mostly_on.is_test_copy(@db)=0) BEGIN;
    DECLARE @message nvarchar(2048)=N'Mostly-On only checks a test copy it restored itself, and '+@db+N' is not one.';
    THROW 50061, @message, 1;
END;

IF (NOT EXISTS (SELECT NULL
                FROM sys.databases AS d
                WHERE d.name=@db
                  AND d.state_desc=N'ONLINE'
                  AND d.owner_sid=SUSER_SID(N'mostly_on_test_owner'))) BEGIN;
    DECLARE @state nvarchar(2048)=N'The test copy '+@db+N' must be online and owned by mostly_on_test_owner first (recover_test_copy).';
    THROW 50062, @state, 1;
END;

EXECUTE AS LOGIN=N'mostly_on_test_owner';
DBCC CHECKDB (@db) WITH NO_INFOMSGS, ALL_ERRORMSGS, TABLERESULTS;
REVERT;

GO

-- Drops a test copy, whatever its state; its users are disconnected first.
CREATE PROCEDURE mostly_on.drop_test_copy
    @db                 sysname
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_database @db=@db;

IF (mostly_on.is_test_copy(@db)=0) BEGIN;
    DECLARE @message nvarchar(2048)=N'Mostly-On only drops a test copy it restored itself, and '+@db+N' is not one.';
    THROW 50061, @message, 1;
END;

DECLARE @kill nvarchar(max);
SELECT @kill=STRING_AGG(CAST(N'KILL '+CONVERT(nvarchar(11), s.session_id)+N';' AS nvarchar(max)), N'')
FROM sys.dm_exec_sessions AS s
WHERE s.database_id=DB_ID(@db)
  AND s.session_id!=@@SPID;

IF (@kill IS NOT NULL) EXECUTE sys.sp_executesql @kill;

DECLARE @sql nvarchar(max)=N'DROP DATABASE '+QUOTENAME(@db)+N';';
EXECUTE sys.sp_executesql @sql;

DELETE FROM mostly_on.test_copies WHERE database_name=@db;

GO

CREATE PROCEDURE mostly_on.header_only
    @path               nvarchar(400)
AS

SET NOCOUNT ON;

EXECUTE mostly_on.check_path @path=@path, @kind='backup';

RESTORE HEADERONLY FROM DISK=@path;

GO
CREATE PROCEDURE mostly_on.filelist_only
    @path               nvarchar(400)
AS
SET NOCOUNT ON;
EXECUTE mostly_on.check_path @path=@path, @kind='backup';
RESTORE FILELISTONLY FROM DISK=@path;
GO

-- Optional msdb cleanup (SQL Server Agent would normally do this).
CREATE PROCEDURE mostly_on.purge_backup_history
    @keep_days          int
AS

SET NOCOUNT ON;

IF (@keep_days IS NULL OR @keep_days<1) THROW 50040, N'Keep at least one day of backup history.', 1;

DECLARE @oldest datetime2(0)=DATEADD(day, -@keep_days, GETDATE());

EXECUTE msdb.dbo.sp_delete_backuphistory @oldest_date=@oldest;

GO

-- A line in the error log (and on Windows the Application event log) for key
-- actions, such as a failover, with the Mostly-On user who started it. WITH LOG
-- needs ALTER TRACE, which only RAISERROR (not THROW) can use for this. The
-- message is an argument, not the format string, so a % in it is harmless.
CREATE PROCEDURE mostly_on.write_errorlog
    @message            nvarchar(1800)
AS

SET NOCOUNT ON;

IF (@message IS NULL) RETURN;

RAISERROR(N'Mostly-On: %s', 10, 1, @message) WITH LOG;

GO

-- --- the shared backup folder --------------------------------------------------
-- Paths are relative to the shared backup folder (see share_path). A relative
-- path in another form is refused with error 50060.

-- Whether a backup file is there, and its size.
CREATE PROCEDURE mostly_on.file_info
    @rel                nvarchar(400)
AS

SET NOCOUNT ON;
DECLARE @path nvarchar(400)=mostly_on.share_path(@rel, 'file');

IF (@path IS NULL) BEGIN;
    DECLARE @refused nvarchar(2048)=N'Mostly-On refused the backup file path '+ISNULL(@rel, N'(none)')+N': it is not <folder>/<type>/<file> in the form Mostly-On uses.';
    THROW 50060, @refused, 1;
END;

DECLARE @exists bit=0, @is_directory bit=0, @size bigint=NULL;
DECLARE @name nvarchar(400)=RIGHT(@rel, CHARINDEX(N'/', REVERSE(@rel))-1);

SELECT @exists=f.file_exists, @is_directory=f.file_is_a_directory
FROM sys.dm_os_file_exists(@path) AS f;

IF (@exists=1)
    SELECT @size=e.size_in_bytes
    FROM sys.dm_os_enumerate_filesystem(LEFT(@path, LEN(@path)-LEN(@name)-1), @name) AS e
    WHERE e.level=0
      AND e.is_directory=0;

SELECT CONVERT(bit, CASE WHEN @exists=1 AND @is_directory=0 THEN 1 ELSE 0 END) AS file_exists, @size AS size_bytes;

GO

-- The files and folders in one backup folder (<folder>/<type>); none if it does not exist.
CREATE PROCEDURE mostly_on.list_folder
    @rel                nvarchar(400)
AS

SET NOCOUNT ON;
DECLARE @path nvarchar(400)=mostly_on.share_path(@rel, 'folder');

IF (@path IS NULL) BEGIN;
    DECLARE @refused nvarchar(2048)=N'Mostly-On refused the folder path '+ISNULL(@rel, N'(none)')+N': it is not <folder>/<type> in the form Mostly-On uses.';
    THROW 50060, @refused, 1;
END;

IF (NOT EXISTS (SELECT NULL FROM sys.dm_os_file_exists(@path) AS f WHERE f.file_is_a_directory=1)) BEGIN;
    SELECT CONVERT(nvarchar(256), NULL) AS name, CONVERT(bit, NULL) AS is_directory, CONVERT(bigint, NULL) AS size_bytes WHERE 1=0;
    RETURN;
END;

-- sys.dm_os_enumerate_filesystem walks subfolders too (and follows links): only the first level is returned.
SELECT e.file_or_directory_name AS name, CONVERT(bit, e.is_directory) AS is_directory, e.size_in_bytes AS size_bytes
FROM sys.dm_os_enumerate_filesystem(@path, N'*') AS e
WHERE e.level=0
ORDER BY e.file_or_directory_name;

GO

-- Whether this SQL Server reaches the shared backup folder (it exists and is a folder).
CREATE PROCEDURE mostly_on.share_check
AS

SET NOCOUNT ON;
DECLARE @root nvarchar(400)=mostly_on.share_path(NULL, 'root');

SELECT @root AS backup_root, CONVERT(bit, ISNULL((SELECT f.file_is_a_directory FROM sys.dm_os_file_exists(@root) AS f), 0)) AS reachable;

GO

-- Creates a backup folder (<folder>/<type>) and its parent if needed. Running
-- it again is harmless. Signed with mostly_on_files (sysadmin, for
-- xp_create_subdir): the checks of share_path are written out here on purpose,
-- so this procedure calls no other module, and there is no dynamic SQL.
CREATE PROCEDURE mostly_on.create_folder
    @rel                nvarchar(400)
AS

SET NOCOUNT ON;
DECLARE @r nvarchar(400)=ISNULL(@rel, N'');
DECLARE @s1 int=CHARINDEX(N'/', @r);
DECLARE @folder nvarchar(400), @type nvarchar(400);

IF (@s1>1 AND CHARINDEX(N'/', @r, @s1+1)=0)
    SELECT @folder=LEFT(@r, @s1-1), @type=SUBSTRING(@r, @s1+1, 400);

IF (@folder IS NULL
    OR @r COLLATE Latin1_General_BIN2 LIKE N'%[^A-Za-z0-9_.~@/-]%'
    OR CHARINDEX(N'..', @r)>0
    OR LEFT(@folder, 1)=N'.'
    OR @type COLLATE Latin1_General_BIN2 NOT IN (N'FULL', N'DIFF', N'LOG', N'DIVERGED')) BEGIN;
    DECLARE @refused nvarchar(2048)=N'Mostly-On refused the folder path '+@r+N': it is not <folder>/<type> in the form Mostly-On uses.';
    THROW 50060, @refused, 1;
END;

DECLARE @root nvarchar(400)=(SELECT s.backup_root FROM mostly_on.settings AS s);
DECLARE @sep nchar(1)=CASE WHEN LEFT(@root, 1)=N'/' THEN N'/' ELSE N'\' END;
WHILE (RIGHT(@root, 1) IN (N'/', N'\') AND LEN(@root)>1) SET @root=LEFT(@root, LEN(@root)-1);

DECLARE @path nvarchar(800)=CASE WHEN @root=N'/' THEN N'' ELSE @root END+@sep+@folder+@sep+@type;
IF (LEN(@path)>400) THROW 50060, N'Mostly-On refused a folder path: it is too long.', 1;

DECLARE @rc int=0;
IF (NOT EXISTS (SELECT NULL FROM sys.dm_os_file_exists(@path) AS f WHERE f.file_is_a_directory=1))
    EXECUTE @rc=master.sys.xp_create_subdir @path;

-- xp_create_subdir reports a failure as a message, not as an error: check the folder.
IF (NOT EXISTS (SELECT NULL FROM sys.dm_os_file_exists(@path) AS f WHERE f.file_is_a_directory=1)) BEGIN;
    DECLARE @failed nvarchar(2048)=N'SQL Server could not create the folder '+@path+N' (xp_create_subdir returned '+CONVERT(nvarchar(11), @rc)+N'). '
        +N'Check that this SQL Server''s service account may write to the shared backup folder.';
    THROW 50064, @failed, 1;
END;

SELECT @path AS path;

GO

-- Deletes one backup file (<folder>/<type>/<file>.bak or .trn). Returns
-- outcome 'deleted', or 'missing' if it was not there. Signed with
-- mostly_on_files (sysadmin, for xp_delete_file): like create_folder, the
-- checks are written out here, with no call to another module and no dynamic
-- SQL. xp_delete_file with file type 0 refuses any file that is not a SQL
-- Server backup.
CREATE PROCEDURE mostly_on.delete_backup_file
    @rel                nvarchar(400)
AS

SET NOCOUNT ON;
DECLARE @r nvarchar(400)=ISNULL(@rel, N'');
DECLARE @s1 int=CHARINDEX(N'/', @r);
DECLARE @s2 int=CASE WHEN @s1>0 THEN CHARINDEX(N'/', @r, @s1+1) ELSE 0 END;
DECLARE @folder nvarchar(400), @type nvarchar(400), @name nvarchar(400);

IF (@s1>1 AND @s2>@s1+1 AND CHARINDEX(N'/', @r, @s2+1)=0)
    SELECT @folder=LEFT(@r, @s1-1), @type=SUBSTRING(@r, @s1+1, @s2-@s1-1), @name=SUBSTRING(@r, @s2+1, 400);

IF (@folder IS NULL
    OR @r COLLATE Latin1_General_BIN2 LIKE N'%[^A-Za-z0-9_.~@/-]%'
    OR CHARINDEX(N'..', @r)>0
    OR LEFT(@folder, 1)=N'.'
    OR LEFT(@name, 1)=N'.'
    OR LEN(@name)<5
    OR @type COLLATE Latin1_General_BIN2 NOT IN (N'FULL', N'DIFF', N'LOG', N'DIVERGED')
    OR RIGHT(@name, 4) COLLATE Latin1_General_BIN2!=CASE @type WHEN N'LOG' THEN N'.trn' ELSE N'.bak' END) BEGIN;
    DECLARE @refused nvarchar(2048)=N'Mostly-On refused to delete '+@r+N': it is not a .bak or .trn backup file at <folder>/<type>/<file> in the form Mostly-On uses.';
    THROW 50060, @refused, 1;
END;

DECLARE @root nvarchar(400)=(SELECT s.backup_root FROM mostly_on.settings AS s);
DECLARE @sep nchar(1)=CASE WHEN LEFT(@root, 1)=N'/' THEN N'/' ELSE N'\' END;
WHILE (RIGHT(@root, 1) IN (N'/', N'\') AND LEN(@root)>1) SET @root=LEFT(@root, LEN(@root)-1);

DECLARE @path nvarchar(800)=CASE WHEN @root=N'/' THEN N'' ELSE @root END+@sep+@folder+@sep+@type+@sep+@name;
IF (LEN(@path)>400) THROW 50060, N'Mostly-On refused a backup file path: it is too long.', 1;

-- xp_delete_file returns 1 both for a missing file and for one it would not delete: look first and after.
IF (NOT EXISTS (SELECT NULL FROM sys.dm_os_file_exists(@path) AS f WHERE f.file_exists=1 AND f.file_is_a_directory=0)) BEGIN;
    SELECT 'missing' AS outcome;
    RETURN;
END;

DECLARE @rc int;
EXECUTE @rc=master.sys.xp_delete_file 0, @path;

IF (EXISTS (SELECT NULL FROM sys.dm_os_file_exists(@path) AS f WHERE f.file_exists=1)) BEGIN;
    DECLARE @failed nvarchar(2048)=N'SQL Server did not delete '+@path+N' (xp_delete_file returned '+ISNULL(CONVERT(nvarchar(11), @rc), N'nothing')+N'): '
        +N'it is not a SQL Server backup file, or this SQL Server''s service account may not delete it.';
    THROW 50065, @failed, 1;
END;

SELECT 'deleted' AS outcome;

GO

-- --- signing ------------------------------------------------------------------
-- A new certificate signs every procedure but create_folder and
-- delete_backup_file; its private key is then removed, so nothing else can
-- ever be signed with it.

DECLARE @password nvarchar(128)=CONVERT(nvarchar(36), NEWID())+N'-Mo!'+CONVERT(nvarchar(36), NEWID());
DECLARE @sql nvarchar(max)=N'CREATE CERTIFICATE mostly_on_signing ENCRYPTION BY PASSWORD='+QUOTENAME(@password, N'''')
    +N' WITH SUBJECT=N''Mostly-On helper procedures'', EXPIRY_DATE=''2099-12-31'';';
EXECUTE sys.sp_executesql @sql;

SELECT @sql=STRING_AGG(CAST(N'ADD SIGNATURE TO mostly_on.'+QUOTENAME(p.name)+N' BY CERTIFICATE mostly_on_signing WITH PASSWORD='+QUOTENAME(@password, N'''')+N';' AS nvarchar(max)), N'')
FROM sys.procedures AS p
WHERE p.schema_id=SCHEMA_ID(N'mostly_on')
  AND p.name NOT IN (N'create_folder', N'delete_backup_file');
EXECUTE sys.sp_executesql @sql;

CREATE LOGIN mostly_on_signing FROM CERTIFICATE mostly_on_signing;
GRANT CONTROL SERVER TO mostly_on_signing;
-- RESTORE onto an existing database checks dbcreator membership, not a permission.
ALTER SERVER ROLE dbcreator ADD MEMBER mostly_on_signing;
ALTER CERTIFICATE mostly_on_signing REMOVE PRIVATE KEY;

GO

-- A second certificate, only for create_folder and delete_backup_file:
-- xp_create_subdir and xp_delete_file check membership of sysadmin, not a
-- permission, so CONTROL SERVER is not enough. Same rules: its private key is
-- removed right after, and nothing else can be signed with it. Changing either
-- procedure (ALTER) drops its signature.
DECLARE @password nvarchar(128)=CONVERT(nvarchar(36), NEWID())+N'-Mf!'+CONVERT(nvarchar(36), NEWID());
DECLARE @sql nvarchar(max)=N'CREATE CERTIFICATE mostly_on_files ENCRYPTION BY PASSWORD='+QUOTENAME(@password, N'''')
    +N' WITH SUBJECT=N''Mostly-On shared backup folder procedures'', EXPIRY_DATE=''2099-12-31'';';
EXECUTE sys.sp_executesql @sql;

SET @sql=N'ADD SIGNATURE TO mostly_on.create_folder BY CERTIFICATE mostly_on_files WITH PASSWORD='+QUOTENAME(@password, N'''')+N';'
    +N'ADD SIGNATURE TO mostly_on.delete_backup_file BY CERTIFICATE mostly_on_files WITH PASSWORD='+QUOTENAME(@password, N'''')+N';';
EXECUTE sys.sp_executesql @sql;

CREATE LOGIN mostly_on_files FROM CERTIFICATE mostly_on_files;
ALTER SERVER ROLE sysadmin ADD MEMBER mostly_on_files;
ALTER CERTIFICATE mostly_on_files REMOVE PRIVATE KEY;

GO

-- --- Mostly-On's own login ------------------------------------------------------------
-- EXECUTE on the procedures, plus read access for health checks and backup history.

DECLARE @login sysname=N'$(ServiceLogin)';
DECLARE @sql nvarchar(max);

IF (IS_SRVROLEMEMBER(N'sysadmin', @login)=0) BEGIN;
    SET @sql=CASE WHEN USER_ID(@login) IS NULL THEN N'CREATE USER '+QUOTENAME(@login)+N' FOR LOGIN '+QUOTENAME(@login)+N'; ' ELSE N'' END
        +N'GRANT EXECUTE ON SCHEMA::mostly_on TO '+QUOTENAME(@login)+N'; '
        +N'GRANT VIEW SERVER STATE TO '+QUOTENAME(@login)+N'; '
        +N'GRANT VIEW ANY DEFINITION TO '+QUOTENAME(@login)+N';';
    EXECUTE sys.sp_executesql @sql;

    SET @sql=CASE WHEN (SELECT COUNT(*) FROM msdb.sys.database_principals AS dp WHERE dp.name=@login)=0
                  THEN N'CREATE USER '+QUOTENAME(@login)+N' FOR LOGIN '+QUOTENAME(@login)+N'; ' ELSE N'' END
        +N'ALTER ROLE db_datareader ADD MEMBER '+QUOTENAME(@login)+N';';
    EXECUTE msdb.sys.sp_executesql @sql;
END;
GO

USE master;

SELECT N'Mostly-On helper procedures version '+CONVERT(nvarchar(11), mostly_on.helper_version())+N' are installed for $(ServiceLogin).' AS result;

GO

SET NOEXEC OFF;
GO
