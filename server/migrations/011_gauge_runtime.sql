-- v3: presence must die with the connection that published it, even for
-- sessions the runtime never formally claimed (headless runs, mid-session
-- switches). Gauges remember their publisher; detach clears by publisher.
ALTER TABLE gauges ADD COLUMN runtime_id TEXT;
