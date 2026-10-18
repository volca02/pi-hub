-- Subagent sessions already report to the hub independently (pi loads
-- pi-hub inside the child session too). What the hub cannot see is the
-- LINK; the parent's pi-subagents extension publishes it, see
-- `session.link` in events.rs.
ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;
ALTER TABLE sessions ADD COLUMN agent_id TEXT;
ALTER TABLE sessions ADD COLUMN agent_type TEXT;

-- The child announces itself after the parent announced it about 100% of
-- the time, but not always: links waiting for a session row live here.
CREATE TABLE IF NOT EXISTS pending_links (
  child_name        TEXT NOT NULL,
  installation_id   TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  agent_type        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (installation_id, child_name)
);
