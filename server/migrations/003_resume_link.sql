-- Resume continuation: pi --resume forks a NEW session file that shares entry
-- ids with its parent. When such a session first syncs, the hub links it to
-- the previous session of the same cwd (continued_from) and archives the
-- parent, so resuming reads as one running thread instead of a pile.
ALTER TABLE sessions ADD COLUMN continued_from TEXT;
