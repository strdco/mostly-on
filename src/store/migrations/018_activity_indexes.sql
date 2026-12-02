-- The Activity page: one timeline of operations and events (repos/activity.js).
-- Operations are paged by the time they started; an operation's events and
-- child operations are looked up by its id; a server's page shows its events.
CREATE INDEX events_operation ON events (operation_id) WHERE operation_id IS NOT NULL;
CREATE INDEX events_server ON events (server_id, ts);
CREATE INDEX operations_created ON operations (created_at);
CREATE INDEX operations_parent ON operations (parent_id) WHERE parent_id IS NOT NULL;
