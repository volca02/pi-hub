-- sync v3: gauges are first-class state. One row per (session, key): the
-- CHECK makes bug50 physically impossible (a TEXT stamp used to outrank
-- every integer under SQLite affinity and wedge the gauge forever), and
-- one LWW rule in one place replaces the duplicated UPDATEs that drifted
-- apart (bug51). During the transition release the legacy sessions.busy*
-- and queue_* columns are maintained as a projection, so every existing
-- reader keeps working unchanged.
CREATE TABLE IF NOT EXISTS gauges (
  session_id TEXT NOT NULL,
  key        TEXT NOT NULL,
  class      TEXT NOT NULL,                 -- 'presence': dies at boot and detach
  stamp      INTEGER NOT NULL CHECK (typeof(stamp) = 'integer'),
  value      TEXT NOT NULL,                 -- JSON payload
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (session_id, key)
);
