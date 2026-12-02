-- Test restores: on a schedule, the newest backups of a managed database are
-- restored as a temporary copy on another server (never its primary),
-- optionally checked with DBCC CHECKDB, timed, and dropped again.
--
-- test_restore_schedules: one row per database that has been set up (opt-in,
-- off by default). kind: 'daily' and 'weekly' as in schedules, or 'days':
-- every every_days days at at_time, counted from start_date (a local
-- YYYY-MM-DD the person chose). follows_default: the schedule is the TEST
-- default in Settings (setting schedule.default_test), and changes with it;
-- server and CHECKDB are always the database's own. server_id: where the copy
-- is restored; a failover onto that server moves it to the former primary.
CREATE TABLE test_restore_schedules (
    database_id             integer PRIMARY KEY REFERENCES databases (id) ON DELETE CASCADE,
    enabled                 integer NOT NULL DEFAULT 0,
    follows_default         integer NOT NULL DEFAULT 1,
    kind                    text NOT NULL CHECK (kind IN ('daily', 'weekly', 'days')),
    at_time                 text NOT NULL,          -- HH:MM, controller local time (TZ)
    weekday                 integer NULL,           -- weekly: 0 = Sunday
    every_days              integer NULL,           -- days: 2-365
    start_date              text NULL,              -- days: local YYYY-MM-DD of the first run
    server_id               integer NULL REFERENCES servers (id),
    checkdb                 integer NOT NULL DEFAULT 1,
    next_run_at             text NULL,
    updated_at              text NOT NULL
) STRICT;

-- One row per test restore that started.
-- restore_seconds: the RESTORE statements and recovery only, without time spent
-- waiting for a free connection, and without CHECKDB.
-- checkdb: NULL when not asked for; 'ok', 'errors' (corruption found), 'failed'
-- (could not complete) or 'stopped' (the server became the primary first).
-- copy_dropped: 0 from the moment this run starts restoring its copy until the
-- copy is gone; the scheduler keeps trying to drop it. A run that never got to
-- restore has nothing to drop (1), so a database of that name it found on the
-- server is never touched.
CREATE TABLE test_restores (
    id                      integer PRIMARY KEY,
    database_id             integer NOT NULL REFERENCES databases (id) ON DELETE CASCADE,
    server_id               integer NOT NULL REFERENCES servers (id),
    operation_id            integer NULL,           -- no foreign key: routine operations are purged
    trigger                 text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
    copy_name               text NOT NULL,
    status                  text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
    started_at              text NOT NULL,
    finished_at             text NULL,
    full_file_id            integer NULL,
    diff_file_id            integer NULL,
    log_count               integer NULL,
    restored_to             text NULL,              -- backup_finish of the newest backup restored
    restore_seconds         real NULL,
    checkdb                 text NULL CHECK (checkdb IN ('ok', 'errors', 'failed', 'stopped')),
    checkdb_errors          integer NULL,
    checkdb_seconds         real NULL,
    checkdb_summary         text NULL,
    error                   text NULL,
    copy_dropped            integer NOT NULL DEFAULT 1
) STRICT;

CREATE INDEX test_restores_database ON test_restores (database_id, id);
