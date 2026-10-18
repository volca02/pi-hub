-- Queue digests are intermediate events: outbox-held but dropped first under
-- pressure, and never emitted at all by extension memory older than the
-- queue mirror. Either way the hub forgets the only truth about what pi is
-- holding, and a cold web view shows no chips for a genuinely queued prompt.
-- The server now keeps the last digest per session (an LWW gauge like
-- busy/busy_stamp) and re-presents it to every cold reader while the session
-- is busy - pi's queue only drains or empties while settling, and a
-- non-busy session with queued text is, by definition, stale.
ALTER TABLE sessions ADD COLUMN queue_json TEXT;
ALTER TABLE sessions ADD COLUMN queue_stamp INTEGER;
