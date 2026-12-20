-- Webhooks: a URL Mostly-On calls once when a SQL Server, or the backup share,
-- has been unreachable for wait_seconds, and not again until it has been seen
-- up (notify/webhooks.js). The request is static: method, URL, headers, body.
--
-- server_id NULL: the backup share (at most one, webhooks_one_share).
-- headers_enc: JSON [[name, value], ...], AES-256-GCM with SECRET_KEY; they
-- often hold a token, so only their names (header_names) leave the controller.
-- fired_at: called during the current outage (NULL = armed). It survives a
-- restart, so a restart during an outage does not call it again.
CREATE TABLE webhooks (
    id              integer PRIMARY KEY,
    server_id       integer NULL UNIQUE REFERENCES servers (id) ON DELETE CASCADE,
    enabled         integer NOT NULL DEFAULT 1,
    method          text NOT NULL CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
    url             text NOT NULL,
    headers_enc     text NULL,
    header_names    text NOT NULL DEFAULT '[]',
    body            text NULL,
    wait_seconds    integer NOT NULL DEFAULT 120,
    fired_at        text NULL,
    last_called_at  text NULL,
    last_result     text NULL,
    last_ok         integer NULL,
    created_at      text NOT NULL,
    updated_at      text NOT NULL
) STRICT;

CREATE UNIQUE INDEX webhooks_one_share ON webhooks ((1)) WHERE server_id IS NULL;
