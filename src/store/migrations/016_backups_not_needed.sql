-- Databases Mostly-On does not manage that a person marked "Does not need
-- backup", so the Overview stops warning that they are never or not recently
-- backed up (public/views/unmanaged.js). Kept apart from discovered_databases,
-- whose rows go whenever a database is not ONLINE, so a staging copy dropped
-- and restored every night keeps its mark. Managing the database removes it.
-- reason: 'recreatable' (a copy that can be made again), or 'read_only' (backed
-- up before it was made read-only: no longer applies once it is writable).
-- note: where that backup is (read-only), for the next person.
CREATE TABLE backups_not_needed (
    server_id               integer NOT NULL REFERENCES servers (id) ON DELETE CASCADE,
    name                    text NOT NULL,
    reason                  text NOT NULL CHECK (reason IN ('recreatable', 'read_only')),
    note                    text NULL,
    created_at              text NOT NULL,
    created_by              text NULL,
    PRIMARY KEY (server_id, name)
) STRICT;
