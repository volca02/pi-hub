-- Pi Hub initial schema

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','user')) DEFAULT 'user',
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Browser sessions: store hash of the cookie token, never the token.
CREATE TABLE web_sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id);

-- Installations: stable machine-level enrollment, bound to one user.
CREATE TABLE installations (
  id           TEXT PRIMARY KEY,              -- 'inst_...' hex id, server-assigned
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  machine_name TEXT,                          -- last reported hostname
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at   TEXT,
  last_seen_at TEXT
);
CREATE INDEX idx_installations_user ON installations(user_id);

-- Installation tokens: verifier only (sha256 hex of the secret).
CREATE TABLE agent_tokens (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label           TEXT NOT NULL DEFAULT '',
  token_hash      TEXT NOT NULL UNIQUE,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at      TEXT,
  last_seen_at    TEXT,
  revoked_at      TEXT
);
CREATE INDEX idx_agent_tokens_installation ON agent_tokens(installation_id);

-- Runtime: one live Pi process generation per installation.
CREATE TABLE runtimes (
  runtime_id        TEXT PRIMARY KEY,         -- 'rt_...' random per process start
  installation_id   TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  epoch             INTEGER NOT NULL DEFAULT 1,
  extension_version TEXT,
  pi_version        TEXT,
  capabilities      TEXT NOT NULL DEFAULT '[]',  -- JSON array
  connected_at      TEXT,
  last_heartbeat_at TEXT,
  last_seq          INTEGER NOT NULL DEFAULT 0,  -- highest contiguous durable seq
  gap_from          INTEGER,                     -- start of unresolved gap, NULL if none
  disconnected_at   TEXT
);
CREATE INDEX idx_runtimes_installation ON runtimes(installation_id);

-- Sessions: keyed by (installation_id, native_id). Survives restarts.
CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,          -- 'ss_...' server id
  installation_id   TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  owner_user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  native_id         TEXT NOT NULL,             -- durable Pi native session identity
  native_path       TEXT,                      -- session file path when known
  name              TEXT,
  cwd               TEXT,
  model             TEXT,
  thinking_level    TEXT,
  context_used      INTEGER,
  context_max       INTEGER,
  active_runtime_id TEXT REFERENCES runtimes(runtime_id),
  archived          INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (installation_id, native_id)
);
CREATE INDEX idx_sessions_owner ON sessions(owner_user_id, archived, updated_at);

-- Canonical + transient events. class: canonical | intermediate | presence
CREATE TABLE session_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  runtime_id TEXT NOT NULL,
  sequence   INTEGER NOT NULL,                 -- per-runtime monotonic
  kind       TEXT NOT NULL,
  class      TEXT NOT NULL CHECK (class IN ('canonical','intermediate','presence')),
  payload    TEXT NOT NULL,                    -- JSON
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX idx_events_runtime_seq ON session_events(runtime_id, sequence);
CREATE INDEX idx_events_session ON session_events(session_id, id);

-- Remote command queue. status lifecycle:
-- pending -> dispatched -> acknowledged -> executing -> completed|failed
-- pending -> cancelled ; dispatched/acknowledged/executing -> unknown on crash
CREATE TABLE commands (
  id              TEXT PRIMARY KEY,            -- 'cmd_...'
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  owner_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  target_native_session_id TEXT NOT NULL,      -- prompt stays pinned to exact session
  kind            TEXT NOT NULL,               -- prompt|interrupt|compact|new_session|switch_session|set_model|set_thinking
  payload         TEXT NOT NULL DEFAULT '{}',  -- JSON
  status          TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','dispatched','acknowledged','executing','completed','failed','cancelled','unknown')),
  position        INTEGER NOT NULL,            -- FIFO order among pending for this session
  idempotency_key TEXT,
  error           TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  dispatched_at   TEXT,
  completed_at    TEXT
);
CREATE UNIQUE INDEX idx_commands_idempotency ON commands(session_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_commands_pending ON commands(session_id, status, position);

CREATE TABLE audit_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  installation_id TEXT,
  kind            TEXT NOT NULL,               -- login_failed|login|logout|token_issue|token_revoke|command|admin|...
  detail          TEXT NOT NULL DEFAULT '{}',  -- JSON, secret-free
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_audit_created ON audit_events(created_at);

-- Single-row config/kv (bootstrap flag bookkeeping, etc.)
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
