-- agent.commands is authoritative latest-wins state (pi's accessible command
-- registry): exactly one row per (session, runtime), same contract as 005.
DELETE FROM session_events WHERE kind = 'agent.commands' AND sequence NOT IN (
  SELECT MAX(sequence) FROM session_events WHERE kind = 'agent.commands'
  GROUP BY session_id, runtime_id
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agentcommands_one
  ON session_events (session_id, runtime_id, kind)
  WHERE kind = 'agent.commands';
