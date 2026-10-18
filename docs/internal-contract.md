# Pi Hub Internal Contract (v1)

Binding contract between `server/`, `web/`, `extension/`. Wire + HTTP shapes live here.
DB schema: `server/migrations/001_init.sql`. IDs: `inst_`/`ss_`/`cmd_` = prefix + 24 hex chars;
`rt_` runtime ids are extension-generated random hex.

## Auth model

- Browser: cookie `hub_session` (HttpOnly, SameSite=Lax, Secure behind proxy) = random 32B b64url; DB stores sha256. Cookie `hub_csrf` (readable) must be echoed in `X-CSRF-Token` header on all non-GET `/api/v1` requests (double-submit). Logout/user-disable deletes web_sessions rows.
- Agent WS auth, two transports one path: the client offers `Sec-WebSocket-Protocol: pi-hub-auth.<token>` (spec-legal; handshake headers are forbidden by RFC 6455 and only work as a runtime extension) and/or sends `Authorization: Bearer <token>`. The server authenticates - header wins if both are present - and on success echoes the offered protocol; a client that offered protocols and receives no echo must fail the connection, which is how an extension detects a server too old to know the protocol path and falls back to header-only. Token = `phub_` + 48 random base64url chars (≥256 bits; alphabet is valid RFC 6455 tchars). DB stores sha256 hex only. Token maps to one installation + user. Revoked/expired token → WS close code 4401, HTTP 401.
- Rate limit login: 10/min/IP in-memory.

## HTTP API `/api/v1` (JSON; errors `{"error":{"code":...,"message":...}}`)

| Method+path | Auth | Body → Response |
|---|---|---|
| POST /init | none | `{username,email,password}` → 201 user; 409 `already_initialized` once any user exists |
| POST /login | none | `{identifier,password}` (username or email) → `{user}` + cookies; 401 `invalid_credentials` |
| POST /logout | session | → 204 |
| GET /me | session | → `{user}` |
| GET /users | admin | → `{users:[user]}` |
| POST /users | admin | `{username,email,password,role}` → 201 user |
| PATCH /users/{id} | admin | any of `{password?,role?,disabled?}` → user; disabling clears web sessions |
| DELETE /users/{id} | admin | → 204 |
| GET /tokens | session | own → `{tokens:[token_record]}` |
| POST /tokens | session | `{label}` → 201 `{record, token}` (plaintext shown once; also creates installation) |
| POST /tokens/{id}/revoke | session | → record; kills live agent WS for that installation |
| GET /installations | session | own → `{installations:[installation]}` (with runtimes incl. live/connectivity) |
| POST /installations/{id}/revoke | session | revoke all tokens → installations list |
| GET /sessions | session | `?include_archived=1` → `{sessions:[session_summary]}` own only |
| GET /sessions/{id} | session | ACL → `{session:session_summary}` |
| GET /sessions/{id}/events | session | `?limit=200&before=<event_rowid>` → `{events:[event],has_more:bool}` ascending, cap limit 500. Window = last `limit` NON-intermediate (content) rows plus ≤600 intermediate rows trailing the newest content row (in-progress stream); paging walks content only |
| POST /sessions/{id}/archive | session | `{archived:bool}` → summary |
| GET /sessions/{id}/commands | session | → `{commands:[command]}` (all statuses, newest first) |
| POST /sessions/{id}/commands | session | `{kind,payload?,idempotency_key?}` → 201 command (queued; waits for matching active session even if offline). Errors: 404/403, 400 `unknown_kind`, 400 `bad_payload`, 409 `capability_unsupported` (kind not advertised by installation's connected runtime) |
| POST /commands/{id}/cancel | owner | pending/dispatched-not-yet-executing → cancelled; else 409 |
| POST /commands/{id}/move | owner | `{position:int}` reorder among pending → command |
| GET /healthz | none | 200 `ok` (process up) |
| GET /readyz | none | 200 when DB ping OK else 503 |
| GET /version | none | `{version, initialized}` — `initialized:false` ⇒ UI shows first-run admin bootstrap |

`user` = `{id,username,email,role,disabled,created_at}`
`token_record` = `{id,installation_id,label,created_at,expires_at,last_seen_at,revoked_at}`
`installation` = `{id,machine_name,created_at,revoked_at,last_seen_at,runtimes:[{runtime_id,epoch,connected,extension_version,pi_version,capabilities,last_heartbeat_at,gap:boolean}]}`
`session_summary` = `{id,installation_id,machine_name,native_id,name,cwd,model,thinking_level,context_used,context_max,archived,active:boolean,state:"active"|"inactive"|"offline",updated_at,last_event_at,gap:boolean,pending_commands:int}`
`event` = `{id,session_id,sequence,kind,class,payload,created_at}`
`command` = `{id,session_id,kind,payload,status,position,error,created_at,dispatched_at,completed_at}`

Command kinds: `prompt {text}`, `interrupt {}`, `compact {}`, `new_session {}`,
`switch_session {native_id}`, `set_model {model_id}`, `set_thinking {level}`.
`switch_session`/`new_session` only valid when session's installation has a connected runtime.

Non-API paths: serve embedded web app (SPA fallback to index.html) from rust-embed of `../web/dist`.

## Agent WebSocket `/api/v1/agent/ws`

All frames JSON objects with `"v":1` and `"type"`. Server→agent close 4401 bad token / 4403 revoked / 4409 replaced by newer connection for same (installation, runtime).

### Agent → Hub

```jsonc
{ "v":1, "type":"hello", "runtime_id":"rt_..", "machine_name":"workstation",
  "extension_version":"0.1.0", "pi_version":"1.0.3", "capabilities":["prompt","interrupt"],
  "last_seq":152,                        // highest seq extension believes server received
  "active_session": { "native_id":"…", "path":"/…/s.jsonl", "name":"API refactor",
                      "cwd":"/home/u/project", "model":"…", "thinking_level":"medium" } }

{ "v":1, "type":"event", "runtime_id":"rt_..", "seq":153,
  "session": { "native_id":"…", "path":"/…", "name":"…", "cwd":"…", "model":"…",
               "thinking_level":"…", "context_used":123, "context_max":200000 },  // optional upsert metadata
  "event": { "kind":"message.end", "class":"canonical", … } }

{ "v":1, "type":"heartbeat", "runtime_id":"rt_..", "ts":1718000000,
  "busy":false, "outbox_events":0, "outbox_bytes":0, "dropped_intermediate":0 }

{ "v":1, "type":"command.status", "runtime_id":"rt_..", "command_id":"cmd_..",
  "status":"executing", "error":null }   // acknowledged|executing|completed|failed|unknown
```

**Gauge frames (sync v3).** Gauges are stamped latest-state signals, not
history: `{"v":1,"type":"gauge","runtime_id":…,"session":{"native_id":…},
"key":"busy"|"queue","stamp":<int>,"payload":{…}}`. Rules, enforced by one
engine (`server/src/gauge.rs`) shared by the legacy event-shaped paths:
stamps MUST be integers (non-numeric is rejected with the socket kept alive -
bug50 began as a TEXT stamp); LWW compares stamps only, ties take newest
arrival; presence-class gauges (busy) are cleared at boot and at detach, and
the extension re-publishes presence on every fresh connection; only
server-known keys apply (unknown keys drop). Effects project onto the legacy
`sessions.busy*/queue_*` columns, which remain the reader interface this
release. Exactly one `agent.queue` event row may exist per session - rows at
or below the live stamp survive alone (a gauge leaves no sediment trail).
`agent.state`/`agent.queue` event frames still work and enter the same
engine; new bundles should prefer gauge frames (no event row is written).

**Resume continuation (hello).** On `/resume` and `/fork`, pi's `session_start`
carries `previousSessionFile`; the next hello's `active_session` repeats it as
`continued_from_path`. The server then archives the predecessor row (same
installation, `native_path` equal) and records `continued_from` on the child -
one live sidebar item per conversation from the first instant, not only once
chain entry-ids prove the overlap. Chain adoption remains the fallback.
**Presence follows the session:** every hello retires this runtime's busy
gauges for sessions other than the now-active one, and detach clears by the
runtime recorded on the gauge row (publisher-scoped, installation-scoped), so
abandoned or unclaimed sessions cannot freeze as "generating".

Event kinds (in `event.kind`), class in parens:
- `message.start` (intermediate) `{message_id, role:"user"|"assistant"}`
- `message.delta` (intermediate) `{message_id, block:"text"|"thinking", text}` — coalesced pieces may contain `\n`-joined fragments
- `message.end` (canonical) `{message_id, role, text, thinking?, source:"local"|"remote"|null, command_id?, model?, usage?:{input,output,cost}}`
- `tool.start` (canonical) `{tool_call_id, message_id, name, args:truncated ≤4KiB JSON string}`
- `tool.update` (intermediate) `{tool_call_id, name, text}`
- `tool.end` (canonical) `{tool_call_id, message_id, name, is_error, output:truncated ≤16KiB}`
- `agent.state` (presence) `{busy:boolean}`
- `session.link` (intermediate) `{agent:{id,type,name,status,description}}` - pi-subagents bridge: the PARENT runtime stamps this (from pi.events `subagents:*`); the server books `sessions.parent_session_id/agent_id/agent_type` on the CHILD row (join: child session name == `${type}#${id.slice(0,8)}`; parked in pending_links if the child has not announced yet). The row itself is scratch.
- `session.meta` (canonical) `{name?,model?,thinking_level?,cwd?,context_used?,context_max?}`
- `history.snapshot` (canonical) `{messages:[ …history message objects below… ]}` — full authoritative replacement for live transcript: server replaces all `message.*`/`tool.*` canonical events for that session with synthesized canonical events from snapshot, resets per-runtime cursor baseline
- `history.gap` (canonical) `{from,to}` explicit loss marker
- `user.queued` (intermediate, **legacy shim**) `{text, mode:"followUp"|"steer", api:1}` — emitted only by extension bundles predating `agent.queue`. Accepted, live-only (never in history windows), rendered as a transient chip pinned at the bottom, and consumed client-side when the eventual user message echo lands (120-char normalized prefix). Rows without `api:1` are ignored. Once ANY `agent.queue` stamp is live for the session, these are dropped unrendered. `agent.queue` remains the queue truth; the shim exists so not-yet-reloaded sessions are not blind.
- `agent.queue` (intermediate) `{digest: string|null, steering: string[], follow_up: string[], api:1}` — **the queue authority**. pi emits `queue_update` on every queue change (console-typed, hub-delivered, edited, consumed, cleared); the extension stamps the full snapshot, deduped on a sha256 prefix of `[steering, follow_up]`. `digest: null` is the hash of "nothing queued" and means the queue is empty. The server rewrites ONE row per (session, runtime) in place (latest wins, enforced by a partial unique index); the web applies snapshots wholesale. On reconnect the extension forces one re-stamp, so hub restarts and web reloads self-heal. When any `agent.queue` item is live for a session, the web suppresses inferred queue UI (command echoes, `user.queued`) for prompt kinds.
- `agent.commands` (intermediate) `{digest, commands:[{name, description?, source?}], api:1}` — pi's accessible slash-command registry (`pi.getCommands()`: extension commands, prompt templates, skill commands). Same stamp contract as `agent.queue` (digest-deduped, one coalesced row per session+runtime, re-stamped on fresh connection edges). The web composer renders `/`-menus from it plus hub-native `/stop` and `/compact` (command kinds). The web thinking selector posts `set_thinking {level}` when the runtime advertises that capability; current level rides `session.meta.thinking_level`.
- `session.compacting` (intermediate) `{reason}` — live "compacting…" interleave from pi's `compaction_start`; the durable `session.compact` marker replaces it when compaction finishes.

History message objects (extension→server, from `ctx.sessionManager.getBranch()`):
`{role:"user"|"assistant"|"tool", tool_call_id?, text, thinking?, name?, is_error?, ts_ms?}`.
Assistant tool calls flattened to role:"tool" rows with `name`,`args_summary`.

Server dedup rule: `message.end`/`tool.end` upsert by `(session_id, runtime_id)`+payload identity — for canonical replay after snapshot, events with `seq ≤ last_durable` are ignored (idempotent via UNIQUE(runtime_id,sequence) INSERT OR IGNORE + ack cursor).

### Hub → Agent

```jsonc
{ "v":1, "type":"hello.ok", "runtime_id":"rt_..", "epoch":7,
  "last_seq":140,          // highest contiguous durable seq for this runtime; agent replays buffered seq>140
  "needs_snapshot":true,   // server has gap or no history and asks for history.snapshot
  "heartbeat_interval_ms":15000, "max_frame_bytes":262144,
  "protocol":1 }

{ "v":1, "type":"event.ack", "runtime_id":"rt_..", "seq":180 }  // highest contiguous durable

{ "v":1, "type":"heartbeat.ok", "ts":1718000001 }

{ "v":1, "type":"command.execute", "command_id":"cmd_..",
  "target": { "installation_id":"inst_..", "native_session_id":"…", "runtime_id":"rt_.." },
  "command":"prompt", "payload":{"text":"…"} }
  // prompt payload may carry "deliver_as":"steer" - while generating, the
  // agent injects the text into the running generation instead of queueing
  // it as a follow-up. Absent or unknown values queue (the old contract).

{ "v":1, "type":"snapshot.request", "reason":"gap"|"cold" }     // asks extension to send history.snapshot ASAP
```

Rules:
- Server acks only after SQLite commit; acks coalesce to highest contiguous seq (gap → hold ack at gap start, store event with gap marker, set `runtimes.gap_from`, send `snapshot.request` once).
- Extension keeps per-runtime FIFO buffer of un-acked events (bounded, canonical preserved first) for replay from `hello.ok.last_seq`.
- Extension sequence starts at 1 per runtime, strictly monotonic.
- Stale runtime: new hello for same (installation_id, runtime_id) bumps epoch, old socket gets 4409.
- Server dispatches `command.execute` only to the connection whose runtime matches the command's session `active_runtime_id`, session not archived, and (for `prompt`) extension advertised that capability. `interrupt` skips FIFO: sent immediately, ahead of pending prompts.
- On disconnect: in-flight command (dispatched/acknowledged/executing) → if no `command.status` was ever received → back to `pending`; if any status received → `unknown`.

## Chain sync (session ref reconciliation; docs/sync-diff-design.md)

Runs alongside the transport above. Durable transcript = pi session entries
(`id`+`parentId` chain) pushed fast-forward onto a per-session ref
(`sessions.tip_entry_id`, `sessions.entry_count`). Live `event` frames are
scratch UX; runtimes that advertise `chain` never use snapshot/gap machinery.

### Ref advertisement (extends `hello`)

```jsonc
{ "v":1, "type":"hello", …,
  "chain": [ { "native_id":"…", "tip":"e1a2c3d4"|null, "count":41 } ] }  // non-empty = chain mode
```

### Hub → Agent

```jsonc
{ "v":1, "type":"chain.check", "native_id":"…", "server_tip":"a1b2…"|null, "force"?:true }
// Sent when an advertised tip differs from the stored ref (including a
// resync reset: server_tip=null + force). Also the answer to chain.have:
// server_tip is then the deepest shared entry (or null = client pushes all).

{ "v":1, "type":"chain.ack", "native_id":"…", "tip":"c3d4…", "applied":12 }   // chunk applied, ref advanced
{ "v":1, "type":"chain.reject", "native_id":"…", "server_tip":"b2c3…", "reason":"not_fast_forward" }
```

### Agent → Hub

```jsonc
{ "v":1, "type":"chain.have", "runtime_id":"rt_..", "native_id":"…", "ids":["tip","parent",…] }  // ≤64, tip-first
{ "v":1, "type":"chain.push", "runtime_id":"rt_..", "native_id":"…",
  "base":"a1b2…"|null,
  "entries":[ { "entry_id":"c3d4…", "parent_id":"a1b2…", "kind":"message.end"|"tool.end"|"session.compact", "payload":{…} } ] }
```

Entry payloads reuse the live event payload vocabulary (so the browser
reducer needs no new kinds), plus server-added `entry_id`/`chain:true`.
Chain content = user/assistant/toolResult messages + compaction markers;
mapped parents skip non-content entries.

Rules:
- Fast-forward only: applies iff `base == stored tip` (or both null, or the
  chunk's last entry already IS the tip = lost-ack resend → idempotent ack).
  Everything else is `chain.reject{server_tip}` — never a held cursor, never
  a server-initiated retry.
- Negotiation is git have-walk: client answers unknown `server_tip` with
  `chain.have` (bounded rounds); server replies deepest shared id; unknown
  after rounds → full push from `base:null` (supersedes the previous
  generation, never deletes).
- A push applies as one transaction; per-entry insert is idempotent via
  UNIQUE(session_id, entry_id WHERE NOT NULL). Ref advances to the last
  entry; `entry_count` recounts.
- Applying chain entries SUPERSEDES (`superseded=1`, never DELETE) the live
  content rows and streamed `message.start` scratch rows they finalize;
  `tool.start` rows survive (args). Fanout payloads of chain rows carry
  `replaces:[ids]` so browsers drop the streamed items; GET /events filters
  `superseded=0`.
- `agent.state` presence is stamped: `{busy, stamp:<monotonic ms>}`; server
  stores last-write-wins by stamp in `sessions.busy/busy_stamp`.
- Chain-mode runtimes: server never sends `snapshot.request`/`needs_snapshot`,
  never holds `event.ack` (every event frame acked immediately), and
  `POST /sessions/{id}/resync` performs ref reset + `chain.check` instead.
- Legacy runtimes (no `chain` in hello) keep the exact snapshot/cursor
  behavior above; the two modes never mix per session: `sessions.chain_mode`
  is set by the first accepted push.

## Browser WebSocket `/api/v1/browser/ws`

Same-origin check (Origin header must match Host for wss; configurable trust). Cookie auth. Subscribe-all-owned (server filters by user).

```jsonc
// → client
{ "v":1, "type":"session.event", "event": {…event row…} }
{ "v":1, "type":"session.upsert", "session": {…session_summary…} }
{ "v":1, "type":"installation.upsert", "installation": {…installation…} }
{ "v":1, "type":"command.update", "command": {…command…} }
// client → server: { "v":1, "type":"ping" } → { "v":1, "type":"pong" }
```

## Extension runtime rules (binding, from spec §5/§17)

Verified against installed pi 1.0.3 (`dist/core/extensions/types.d.ts`):
- Events used: `session_start`, `session_info_changed`, `session_shutdown`, `session_compact`,
  `agent_start`, `agent_end`, `agent_settled`, `message_start`, `message_update`, `message_end`,
  `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `model_select`,
  `thinking_level_select`.
- Handlers: sync snapshot + `outbox.tryEnqueue` only. Never `await` inside handlers.
- Footer: `ctx.ui.setStatus("pi-hub", text|undefined)` — called only from live handler/command contexts, coalesced ≤2/s.
- Capability map to real API: prompt→`pi.sendUserMessage(text,{deliverAs})` (idle: plain; busy: reject `executing` state → server keeps queued? no: busy prompt → status `executing` only when accepted; extension reports failed with "busy" if unsafe; MVP: send with deliverAs:"followUp" when busy); interrupt→`ctx.abort()`; compact→`ctx.compact()`; new_session/switch_session→ **command-context-only** ops (`newSession`/`switchSession`) — commands handlers get `ExtensionCommandContext`, but remote dispatch happens from WS worker without one. MVP: advertise `session_switch`/`new_session` only if pi exposes them via non-command path; otherwise DO NOT advertise (server UI hides). Keep capabilities: `prompt`, `interrupt`, `compact`, `set_thinking` (`pi.setThinkingLevel`), `set_model` needs `Model` object from `ctx.modelRegistry` — advertise `set_thinking` only.
- Generation token: every socket/timer callback carries `gen`; obsolete-gen callbacks no-op. `session_shutdown` bumps gen, closes socket, clears timers, clears status. `session_start` starts worker async (never in factory).
- Config: `~/.pi/agent/pi-hub/config.json` `{endpoint, installation_id?}`; creds `credentials.json` 0600 `{token}`. Atomic write (tmp+rename), dir 0700.
- Commands: `/hub-doctor [--probe] [--verbose] [--json]`, `/hub-setup`, plus `/hub-on`, `/hub-off`, `/hub-reconnect`. Setup uses `ctx.ui.input` (secret via `ctx.ui.editor` is visible → if `!ctx.hasUI` print instructions, never hang).

**Live `history.snapshot` is non-destructive:** a snapshot rebuilds only a
transcript that has no conversation items yet (cold open, resync). Applied onto
a populated transcript it renders a compaction divider instead - pi's own
snapshot drops tool calls after compaction, so blind replacement reads as
"tool calls vanish when the turn settles".

**Extension self-update:** `GET /api/v1/ext/manifest` carries `x-ext-version`,
sha256 over the sorted `name\0content` of every served `.ts` file (12 hex chars).
The extension digests its installed files the same way; on each fresh connection
an installed directory (a path containing an `extensions/` segment; developer
checkouts are exempt) adopts the hub's bundle when the digests differ. The
complete download must digest to the server version *before* any write; files
land via per-file tmp+rename. Running code is never swapped mid-turn - updates
apply on the next `/reload` or session start, and the user is notified.
`/hub-update` runs the same flow manually and always reports. The fresh-install
installer pins the same way: it captures `x-ext-version` from the manifest headers,
recomputes the digest over the staged bytes (C-sorted `name\0content`, sha256,
first 12 hex) and refuses to install on mismatch or on a hub that sends no digest.
The runtime hello
reports the installed bundle digest as `extension_version`.

## Server behavior summary

- Argon2id password hashes (m=64MiB,t=3,p=1 defaults ok).
- Token verifier: sha256 hex of token string.
- Login/revocation/command/admin/audit → `audit_events`.
- Retention: prune `intermediate`+`presence` events older than 24h or >20k rows/session (cron tick every 10 min).
- Dispatch tick: on queue insert, on runtime connect, on command.status completed/failed, every 15s safety tick.
- One in-flight command per runtime (interrupt exempt from queue but still requires connected runtime + active session).
- Config env: `PI_HUB_BIND` (default 127.0.0.1:8080), `PI_HUB_PUBLIC_URL`, `PI_HUB_DATABASE_URL` (default `sqlite://data/pi-hub.db?mode=rwc`), `PI_HUB_TRUST_PROXY` (bool), `PI_HUB_COOKIE_SECURE` (bool), `PI_HUB_MAX_EVENT_BYTES` (default 65536).
- Logs: `tracing` JSON to stdout, no tokens/prompt content.
