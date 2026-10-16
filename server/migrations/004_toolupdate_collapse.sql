-- tool.update is transient progress state, not history: one row per
-- (session, runtime, tool call), updated in place. Agent tools emitted one
-- full-state row per spinner tick (~12/s, 10k+ rows per subagent run).
-- Collapse what exists, then enforce it with a partial unique index.
DELETE FROM session_events
 WHERE kind = 'tool.update'
   AND rowid NOT IN (
     SELECT MAX(rowid) FROM session_events WHERE kind = 'tool.update'
      GROUP BY session_id, runtime_id, tool_call_id
   );

CREATE UNIQUE INDEX IF NOT EXISTS idx_toolupdate_one
    ON session_events (session_id, runtime_id, tool_call_id)
 WHERE kind = 'tool.update';
