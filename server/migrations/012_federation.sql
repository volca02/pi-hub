-- Federation (docs/federation-design.md). All of it is dormant until a peer
-- row exists: no peers, no behavior change - the hub stays exactly the
-- standalone product it was. Composable by construction.

-- A session's home hub. '' = owned here (writer's hub); anything else marks
-- the row as a replica that this hub must never write to.
ALTER TABLE sessions ADD COLUMN origin_hub_id TEXT NOT NULL DEFAULT '';

-- Peer registry. id is ours from birth; hub_id (theirs) binds TOFU on the
-- first authenticated hello and guards against linking ourselves.
-- direction: 'dial' = we call out (endpoint required); 'accept' = they call
-- us. token_hash is the shared secret for the pairing (same sha256 recipe as
-- agent_tokens). owner_user is the local viewer granted the peer's sessions
-- (peers are your own machines - v1 trust model, one owner per pairing).
CREATE TABLE peers (
  id           TEXT PRIMARY KEY,               -- 'ph_...' ours, stable handle
  hub_id       TEXT UNIQUE,                    -- theirs, NULL until first hello
  label        TEXT NOT NULL,
  direction    TEXT NOT NULL CHECK(direction IN ('dial','accept')),
  endpoint     TEXT,
  token_hash   TEXT NOT NULL,
  token_secret TEXT,                     -- raw secret for 'dial' rows only (the pasted accept-side mint)
  state        TEXT NOT NULL DEFAULT 'disabled'
                 CHECK(state IN ('disabled','connecting','up','down')),
  owner_user   INTEGER NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT
);

-- The installation a peer's sessions live under, one per peer, so the
-- existing (installation_id, native_id) uniqueness carries replicas without
-- ever colliding with local rows.
CREATE TABLE peer_installations (
  peer_id          TEXT PRIMARY KEY REFERENCES peers(id) ON DELETE CASCADE,
  installation_id  TEXT NOT NULL
);
