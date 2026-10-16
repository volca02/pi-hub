-- agent.queue is authoritative latest-wins state: exactly one row per
-- (session, runtime). pi re-stamps on every queue_update, so history adds
-- nothing; keeping every stamp would resurrect the tool.update spam.
DELETE FROM session_events WHERE kind = 'agent.queue' AND sequence NOT IN (
  SELECT MAX(sequence) FROM session_events WHERE kind = 'agent.queue'
  GROUP BY session_id, runtime_id
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agentqueue_one
  ON session_events (session_id, runtime_id, kind)
  WHERE kind = 'agent.queue';
