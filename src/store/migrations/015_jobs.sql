-- Jobs: a T-SQL batch that runs on the primary of a managed database, on a
-- schedule or by hand (for servers without SQL Server Agent). Each run is an
-- operation of type 'job'; a run stopped by a user ends 'stopped'.
-- The schedule columns mean what they mean in schedules, plus kind 'none'
-- (only started by hand). enabled: the "Run on schedule" switch, so a paused
-- job keeps its schedule.
CREATE TABLE jobs (
    id                      integer PRIMARY KEY,
    name                    text NOT NULL COLLATE NOCASE UNIQUE,
    database_id             integer NOT NULL REFERENCES databases (id),
    sql_text                text NOT NULL,
    alert_on_failure        integer NOT NULL DEFAULT 0,
    kind                    text NOT NULL CHECK (kind IN ('none', 'interval', 'daily', 'weekly')),
    enabled                 integer NOT NULL DEFAULT 1,
    interval_minutes        integer NULL,
    at_time                 text NULL,              -- HH:MM, controller local time (TZ)
    weekday                 integer NULL,           -- 0 = Sunday
    next_run_at             text NULL,
    last_run_at             text NULL,
    last_status             text NULL CHECK (last_status IN ('running', 'ok', 'failed', 'stopped')),
    last_error              text NULL,
    last_operation_id       integer NULL,           -- no foreign key: routine operations are purged
    created_at              text NOT NULL,
    created_by              text NULL,
    updated_at              text NOT NULL
) STRICT;

-- A new operation status, 'stopped'. SQLite cannot change a CHECK constraint,
-- so the table is rebuilt (the runner turns foreign keys off, so rows that
-- refer to it stay).
CREATE TABLE operations_new (
    id                      integer PRIMARY KEY,
    type                    text NOT NULL,
    database_id             integer NULL REFERENCES databases (id) ON DELETE SET NULL,
    server_id               integer NULL REFERENCES servers (id),
    parent_id               integer NULL REFERENCES operations (id),
    params                  text NOT NULL DEFAULT '{}',
    status                  text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'interrupted', 'resolved', 'stopped')),
    current_step            text NULL,
    steps                   text NOT NULL DEFAULT '[]',
    ctx                     text NOT NULL DEFAULT '{}',
    error                   text NULL,
    created_at              text NOT NULL,
    updated_at              text NOT NULL,
    finished_at             text NULL,
    created_by              text NULL
) STRICT;

INSERT INTO operations_new (id, type, database_id, server_id, parent_id, params, status, current_step, steps, ctx, error,
                            created_at, updated_at, finished_at, created_by)
SELECT id, type, database_id, server_id, parent_id, params, status, current_step, steps, ctx, error,
       created_at, updated_at, finished_at, created_by
FROM operations;

DROP TABLE operations;
ALTER TABLE operations_new RENAME TO operations;

CREATE INDEX operations_status ON operations (status, created_at);
