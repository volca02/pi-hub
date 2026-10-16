-- Chain sync v2 (docs/sync-diff-design.md).
-- The session ref is git-style: tip_entry_id + entry_count. Entries are
-- content rows keyed by pi's own (id, parentId) chain; live streaming rows
-- stay, but chain application supersedes them. runtime_id/per-runtime seq
-- remain transport-only bookkeeping.

ALTER TABLE sessions ADD COLUMN tip_entry_id TEXT;
ALTER TABLE sessions ADD COLUMN entry_count INTEGER NOT NULL DEFAULT 0;
-- 1 once the runtime negotiated a chain for this session; reads prefer
-- chain rows and hide superseded ones.
ALTER TABLE sessions ADD COLUMN chain_mode INTEGER NOT NULL DEFAULT 0;
-- Authoritative presence (stamped): latest agent.state wins by stamp, not by
-- transcript row order.
ALTER TABLE sessions ADD COLUMN busy INTEGER;
ALTER TABLE sessions ADD COLUMN busy_stamp INTEGER;

ALTER TABLE session_events ADD COLUMN entry_id TEXT;
ALTER TABLE session_events ADD COLUMN parent_id TEXT;
ALTER TABLE session_events ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;
-- Denormalized join keys so chain application can supersede the matching
-- live streaming rows without JSON functions.
ALTER TABLE session_events ADD COLUMN message_id TEXT;
ALTER TABLE session_events ADD COLUMN tool_call_id TEXT;

-- One row per chain entry per session (fast-forward re-pushes are no-ops).
CREATE UNIQUE INDEX idx_events_session_entry
  ON session_events(session_id, entry_id)
  WHERE entry_id IS NOT NULL;
CREATE INDEX idx_events_session_live_msg
  ON session_events(session_id, message_id)
  WHERE entry_id IS NULL AND superseded = 0;
CREATE INDEX idx_events_session_live_tool
  ON session_events(session_id, tool_call_id)
  WHERE entry_id IS NULL AND superseded = 0;
