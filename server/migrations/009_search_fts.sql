-- Transcript search. A trigram FTS index over the human-visible text of
-- durable events. Indexed by TRIGGER on session_events, so every ingest
-- path (live, chain settle, snapshot re-seed, interop fakes) indexes
-- automatically, and every delete path (sweeps, GC, re-seed) cleans up
-- automatically. The chain remains the source of truth: if this table is
-- ever dropped or corrupted, startup backfill rebuilds it from
-- session_events. rowid is the session_events.id, which is what search
-- results hand back to the browser for jump-to-hit.
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  session_id,
  kind UNINDEXED,
  created_at UNINDEXED,
  body,
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS events_fts_ins AFTER INSERT ON session_events
WHEN NEW.kind IN ('message.end', 'tool.start', 'tool.end')
BEGIN
  INSERT OR REPLACE INTO events_fts(rowid, session_id, kind, created_at, body)
  VALUES (
    NEW.id,
    NEW.session_id,
    NEW.kind,
    NEW.created_at,
    substr(
      CASE
        WHEN NEW.kind = 'message.end' THEN
          coalesce(json_extract(NEW.payload, '$.role'), '') || ' ' ||
          coalesce(json_extract(NEW.payload, '$.text'), '') || ' ' ||
          coalesce(json_extract(NEW.payload, '$.thinking'), '')
        WHEN NEW.kind = 'tool.start' THEN
          coalesce(json_extract(NEW.payload, '$.name'), '') || ' ' ||
          substr(coalesce(json_extract(NEW.payload, '$.args'), ''), 1, 800)
        ELSE -- tool.end
          coalesce(json_extract(NEW.payload, '$.name'), '') || ' ' ||
          substr(coalesce(json_extract(NEW.payload, '$.output'), ''), 1, 800)
      END,
      1,
      4000
    )
  );
END;

CREATE TRIGGER IF NOT EXISTS events_fts_del AFTER DELETE ON session_events
BEGIN
  DELETE FROM events_fts WHERE rowid = OLD.id;
END;
