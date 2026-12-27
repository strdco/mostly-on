-- How big databases and volumes were, to tell when one runs out of room at the
-- rate it grows (engine/growth.js). kind 'database': the allocated size of its
-- data files (no log files), once a day; 'volume': the space used on a volume
-- that holds database files (name: as in the health check), every 6 hours.
-- Retention deletes rows the forecasts no longer look at.
CREATE TABLE size_samples (
    server_id   integer NOT NULL REFERENCES servers (id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN ('database', 'volume')),
    at          text NOT NULL,
    name        text NOT NULL,
    bytes       integer NOT NULL,
    PRIMARY KEY (server_id, kind, at, name)
) STRICT, WITHOUT ROWID;
