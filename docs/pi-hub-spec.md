# Pi Hub — Product and Technical Specification

**Version:** 0.2 (MVP)  
**Status:** Implementation specification  
**Components:** Rust server, browser UI, Pi TypeScript extension  
**Primary constraint:** The extension must never block normal Pi execution on network or Hub activity.

## 1. Purpose and scope

Pi Hub is a small, self-hosted control plane for multiple [Pi](https://pi.dev/) coding-agent processes. Users authenticate in the Hub web application, issue installation credentials, connect Pi processes through an extension, inspect live and historical sessions, and send or queue prompts and supported commands to an active session.

The Hub **does not replace Pi's agent execution or native session storage**. Pi remains the source of truth for conversation execution. The Hub stores a synchronized conversation projection, session registry, and durable remote-command queue.

The product must be simple to deploy as one Rust server container with SQLite and bundled web assets. The web interface should be clean, fast, keyboard-friendly, responsive, and focused on session operation rather than server administration.

### 1.1 MVP includes

- Local user accounts and administrator-created users.
- Per-user installation tokens, revocation, and generated shell installation commands.
- Outbound authenticated extension-to-Hub WebSocket connection.
- Multiple machines and multiple Pi processes per machine.
- Live and historical sessions, including reactivation when an existing Pi session is reopened.
- Incremental message, thinking, tool, lifecycle, and metadata updates.
- Durable server-side FIFO prompt queues with cancellation and visible states.
- Remote send, interrupt, compaction, session switch/new session, model and thinking-level operations **only where supported by the installed Pi API**.
- Browser-based session viewer and remote composer.
- **Non-blocking extension runtime, footer status, `/hub doctor`, and `/hub setup`.**
- Docker deployment, health endpoints, structured operational logs.

### 1.2 Not in MVP

- File management or file editor (design extension points for later).
- General-purpose terminal or arbitrary remote shell command endpoint.
- Team/shared-session access, SSO, mobile apps, hosted SaaS.
- Multi-server deployment, Redis/message broker, search indexing.
- Guaranteed offline remote execution or automatic launching of stopped Pi processes.

## 2. System model

```text
Browser ── HTTPS / browser WebSocket ──┐
                                      │
                                 Pi Hub (Rust)
                            ┌─────────┴─────────┐
                            │ Axum + Tokio      │
                            │ Auth / ACL        │
                            │ Agent registry    │
                            │ Event ingest      │
                            │ Queue dispatcher  │
                            │ Browser fan-out   │
                            │ SQLite WAL        │
                            └─────────┬─────────┘
                                      │ outbound WebSocket from agents
                         ┌────────────┼────────────┐
                         │            │            │
                     Pi process   Pi process   Pi process
                     Extension    Extension    Extension
                     Machine A    Machine A    Machine B
```

There is no inbound network listener on a Pi host. A machine may run several Pi processes. Each process has its own ephemeral **runtime ID** and WebSocket, while a saved session maintains its stable **session ID**.

### 2.1 Ownership and identity

- **User:** authenticated Hub account and ACL boundary.
- **Installation:** machine-level extension enrollment; bound to exactly one Hub user and one token identity.
- **Runtime:** a single live Pi process/extension runtime generation. Changes on process restart; may also change after Pi extension runtime recreation.
- **Session:** a durable Pi session, keyed by `(installation_id, native_session_identity)`; it survives Pi restarts and Hub restarts.
- **Connection:** one authenticated WebSocket transport, replaceable on reconnect.
- **Command:** unique durable Hub request with explicit session target, status, and idempotency key.

Prefer Pi's durable native session ID when verified stable on the target version; otherwise use an installation-scoped stable mapping anchored to the session file identity. Do not use session display name, cwd, or runtime ID as the session primary key. Detect collisions and ambiguous identities explicitly.

### 2.2 Session semantics

- New session → create a durable session record.
- Existing session reopened → update existing record, mark active, attach current runtime.
- Pi switches away → detach prior active session; it becomes inactive but history remains available.
- Pi process exits / heartbeat expires → runtime offline; all formerly active sessions become offline.
- Same Pi session reopened later → same history, not a duplicate session.
- Archive in Hub → hide from normal views; do not delete or modify the native Pi session.
- One runtime has at most one current session; a session must not have two authoritative runtime owners without an explicit conflict state.

A Hub page may display offline history but **cannot execute prompts in an offline process**. Offline queue items wait until the intended session is active in a matching Pi runtime. Reconnection to a different session never redirects the queue.

## 3. Technology and deployment

| Layer | Choice |
|---|---|
| Server | Rust, Axum, Tokio |
| Persistence | SQLite, WAL mode, SQLx migrations |
| Browser | React, TypeScript, Vite |
| UI | Tailwind CSS, shadcn/ui-style primitives |
| Transport | JSON over WebSocket, protocol-versioned |
| Extension | TypeScript using supported Pi extension APIs |
| Passwords | Argon2id |
| Deployment | One non-root Docker container + persistent volume |
| TLS | Reverse proxy / ingress; mandatory outside localhost |

Compile UI assets and embed/serve them from Rust. No production Node frontend service. No message broker in the MVP.

Example deployment:

```yaml
services:
  pi-hub:
    image: ghcr.io/your-org/pi-hub:0.1.0
    restart: unless-stopped
    ports:
      - '127.0.0.1:8080:8080'
    environment:
      PI_HUB_PUBLIC_URL: https://hub.example.com
      PI_HUB_BIND: 0.0.0.0:8080
      PI_HUB_DATABASE_URL: sqlite:///data/pi-hub.db
    volumes:
      - pi-hub-data:/data

volumes:
  pi-hub-data:
```

The image name is illustrative, not an existing release. Expose `/healthz` and `/readyz`. Validate forwarded headers against a trusted proxy configuration.

## 4. Authentication, users, and tokens

### 4.1 Users

- Bootstrap a first administrator through an explicit one-time initialization process.
- Administrator creates, disables, and deletes users.
- Each user authenticates with username/email and password.
- Browser sessions use HttpOnly, Secure, SameSite cookies and CSRF defenses.
- Default account policy: see only own installations, sessions, events, and commands.
- Administrators manage accounts but do not automatically gain conversation-reading privileges.
- Revoke browser sessions when a user is disabled; use rate limiting on login.

### 4.2 Installation credentials

- Per-user named tokens generated with at least 256 bits of CSPRNG entropy.
- Token shown once; only a non-reversible server-side token verifier is stored.
- Token carries installation scope, not browser privileges.
- Token has issue, expiry (optional), last-seen, and revocation timestamps.
- Revoke immediately disconnects all associated agent connections and prevents reconnect.
- The MVP binds a token to a single installation identity. To enroll another installation, issue another token.
- Never include token in log lines, diagnostic output, URL query parameters, or telemetry.

### 4.3 Installation

The web UI generates a pasteable installation recipe tied to the token and canonical endpoint. A two-step recipe can avoid running an uninspected remote installer:

```sh
curl -fsSLo /tmp/pi-hub-install.sh https://hub.example.com/install.sh
# Inspect script before running. It should validate a pinned extension artifact.
sh /tmp/pi-hub-install.sh --endpoint https://hub.example.com
# Installer reads the token from a hidden prompt or stdin, not argv.
```

An optional one-line convenience form is permitted only if it does not expose the credential in shell history, process arguments, or URL parameters. The UI must clearly indicate how to supply the token securely. Never place the token in the downloaded extension source.

Installer requirements:

1. Verify supported Pi and Node.js versions.
2. Install the pinned extension package/release with integrity verification.
3. Write endpoint/installation identity to config and token to a separate `0600` credentials file.
4. Use atomic writes with restrictive directory permissions.
5. Never echo token in output or failure logs.
6. Print how to reload Pi, run `/hub doctor`, and revoke the token.
7. Be idempotent; upgrades do not silently overwrite credentials.

Suggested layout:

```text
~/.pi/agent/extensions/pi-hub/index.ts
~/.pi/agent/pi-hub/config.json
~/.pi/agent/pi-hub/credentials.json     # mode 0600
```

The extension must also work without the installer via `/hub setup`.

## 5. Critical extension contract: asynchronous, non-blocking

**Non-negotiable invariant:** No Pi extension event handler or Pi UI operation may wait for Hub network availability, a WebSocket write, a server acknowledgement, a history replay, or background synchronization to finish. The agent must perform normally when the Hub is absent, slow, broken, or returning errors.

### 5.1 Architecture

Implement the extension as independent components:

```text
Pi events / native commands
          │ synchronous snapshot + bounded enqueue
          ▼
  Event Adapter ──► Bounded Outbox ──► Async Connection Worker ──► Hub
          │                                  ▲
          ▼                                  │
   Status Snapshot ◄── State Machine ◄───────┘
          ▲
     Pi footer

Hub commands ──► Inbound Validator ──► Session-aware Pi Dispatcher
                                             │
                                  async status acknowledgements
```

- **Event adapter:** synchronously copy minimal immutable fields; enqueue without blocking, then return to Pi.
- **Outbox:** bounded by bytes and count, preserving ordering for durable events.
- **Connection worker:** asynchronous WebSocket lifecycle, reconnect, heartbeat, batch transport, acks, replay, and retry; it never runs inside a Pi event handler.
- **Inbound dispatcher:** validates command IDs, supported capabilities, target session and active runtime before invoking supported Pi operations.
- **Status store:** a plain state snapshot, updated by workers and periodically rendered to the Pi footer.
- **Diagnostics:** reads snapshots and performs opt-in bounded probes; does not pause agent activity.

### 5.2 Pi event handlers

Handlers should only normalize and enqueue events. Their intended structure is:

```ts
pi.on('message_update', (event, ctx) => {
  // No network await, filesystem await, or blocking retry here.
  const payload = normalizeStreamingDelta(event);
  outbox.tryEnqueue(payload);
});
```

Pseudocode only: actual event typing and payload normalization must match the supported Pi version. Avoid heavy serialization, synchronous filesystem I/O, expensive history scans, or await chains in streaming callbacks.

**Performance budget (design targets, not hard realtime guarantees):**

- Normal handler processing: under 1 ms p95 locally, excluding unavoidable Pi dispatch overhead.
- No increase in model/tool completion latency attributable to network RTT.
- Rendering and network transmission occur asynchronously.
- Streaming events can be micro-batched every 20–100 ms instead of sending a WebSocket frame per token.

### 5.3 Backpressure, event classes, and loss

Not all events have equal durability requirements.

| Class | Examples | Strategy |
|---|---|---|
| Canonical | final messages, session transitions, command state, tool final results | Preserve order; durable sync required eventually |
| Intermediate | message deltas, tool progress, interim thinking deltas | Batch/coalesce; may drop under pressure |
| Presence | heartbeats, token speeds, ephemeral status | Latest-value-wins; may drop |

- Bounded in-memory outbox; configurable limit, e.g. 8 MiB and 10,000 records.
- Never allow unbounded growth from a disconnected Hub.
- Coalesce deltas per message/content block; drop intermediate deltas first.
- A dropped intermediate delta increments counters and sets `syncing`/degraded status.
- A lost canonical event **must not be silently classified as synced**. Mark a resync-required gap; use a subsequent authoritative native session-history snapshot to repair it.
- Do not block Pi while waiting for queue capacity.
- Do not synchronously write a local journal from callbacks.
- Optional bounded asynchronous local spool can be added later for extended offline resilience. Without it, in-memory events can be lost on process exit; reconnect/history reconciliation must repair canonical history where possible.
- Status `synced` requires zero unresolved canonical gaps, not necessarily delivery of every transient delta.

### 5.4 Connection worker

- Start asynchronously from `session_start` or explicit user command, not as a long-lived side effect of the extension factory.
- Reconnect with exponential backoff and randomized jitter (1 s initial, 30 s cap).
- Ping/pong or application heartbeat; classify stale connections after timeout.
- Timeouts on DNS, TLS, handshake, writes, acknowledgements, and diagnostic probes.
- Server acks only after an event has been durably committed.
- Preserve event sequencing per runtime generation and report gap markers.
- Resume from server cursor; replay available buffered events.
- Reconcile from authoritative Pi history if replay cannot fill a gap.
- Respect explicit pause/disable and revoked-token states.
- Abort and clean up sockets/timers at extension shutdown/reload; cleanup must be idempotent.

### 5.5 Lifecycle / stale-context avoidance

Pi replaces extension contexts across certain session changes and reloads. A saved `ctx` or command context is not valid forever.

- **Never store an old `ctx` inside connection workers, intervals, socket callbacks, or queue dispatchers.**
- Event handlers may read values from the currently supplied context and immediately copy plain data into the status/session snapshot.
- All eventual Pi control operations must go through the current active extension runtime and current supported Pi API references.
- Session-changing commands must use Pi's official transition mechanism; any post-transition work must use the replacement context/callback when applicable.
- On `session_shutdown`, invalidate generation, disconnect transport, stop timers, abort workers, and prevent old callbacks from publishing status.
- On `session_start`, create fresh generation-scoped resources and reconnect in the background.
- On reload, do not access UI through a captured prior context; the new extension runtime establishes its own status updates.
- Give every callback a generation token; ignore callbacks from an obsolete generation.
- Reconnect/session replay must never mutate or write to the Pi session file directly.

**Version-sensitive note:** Pi's lifecycle semantics have evolved, including whether a session switch recreates extension instances. Implement to the installed version's documented lifecycle and treat generation replacement as an explicit teardown/rebind boundary. Verify with integration tests.

## 6. Pi footer status indicator

Use Pi's extension UI status mechanism, e.g. `ctx.ui.setStatus('pi-hub', text)`, only while the context is valid and UI is available. Do not use a stale context from a timer. Maintain a minimal, readable one-line footer entry.

### 6.1 Status states

| State | Suggested text | Definition |
|---|---|---|
| Not configured | `Hub: setup` | Endpoint/token missing or invalid local config |
| Disabled | `Hub: off` | User explicitly disabled connection |
| Connecting | `Hub: connecting` | Initial DNS/TLS/WebSocket attempt |
| Authenticating | `Hub: auth` | Transport open; handshake pending |
| Syncing | `Hub: syncing (42)` | Connected; canonical event sync/reconciliation incomplete; number is pending count |
| Synced | `Hub: synced` | Connected, healthy heartbeat, canonical events acknowledged, no known history gap |
| Offline | `Hub: offline (42)` | Disconnected; local pending count shown |
| Error | `Hub: error` | Configuration/auth/protocol or unrecoverable reconciliation error |
| Degraded | `Hub: degraded` | Connected but events dropping, buffer pressure, excessive lag, or gap unresolved |

States should be text-readable without color. Optional semantic color can supplement, never replace, status text.

**Priority:** disabled/unconfigured → terminal config/auth error → transport offline → degraded/gap → syncing → synced. UI reports actual last-known worker state, not optimistic status.

### 6.2 Status details and rate limiting

- No modal notifications on transient connection changes; footer is sufficient.
- Update on actual state transitions or materially changed counts, coalesced to no more than ~2 updates/s.
- Short transient transport failures transition to offline; error reserved for actionable faults.
- Unhealthy server heartbeat makes `synced` ineligible.
- Include last successful sync and current error in `/hub doctor`, not necessarily in footer.
- The footer must remain responsive while streaming.
- Clear status during shutdown where safely possible, and re-establish on new runtime startup.

### 6.3 Avoiding stale UI contexts

Status rendering should happen from fresh lifecycle/command contexts at safe points, never from a raw `setInterval` callback holding an old `ctx`. Use the installed Pi version's supported safe UI update mechanisms; where there is no valid UI context, just update the internal status snapshot and render at the next safe lifecycle event. A missing UI capability must not crash the worker.

## 7. Pi diagnostic and setup commands

Provide two top-level commands for maximum compatibility:

- `/hub-doctor` — always available, including while disconnected.
- `/hub-setup` — interactive setup/update.

Optionally expose `/hub doctor` and `/hub setup` if the Pi command-dispatch API supports reliable subcommands. Document `/hub-doctor` and `/hub-setup` as the guaranteed interface. Optionally add `/hub-status`, `/hub-reconnect`, `/hub-off`, `/hub-on` convenience commands.

### 7.1 `/hub-doctor`

Runs quickly, works without network, and never blocks a running agent. Default mode reports cached state. `--probe` may asynchronously test endpoint reachability and authentication with strict timeouts; `--verbose` expands counters; `--json` returns structured, secret-free output when feasible.

Example:

```text
Pi Hub diagnostics
──────────────────────────────────────────────
Extension        0.1.0
Configuration    valid
Endpoint         https://hub.example.com
Credentials      present (redacted)
Installation     workstation / inst_••••3a91
Runtime          rt_••••b624
Session          API refactor / ss_••••9912
Connection       connected · 3m 12s
Authentication   accepted
Sync             synced
Outbox           0 events / 0 KiB
Last ack         1s ago · seq 8159
Last heartbeat   4s ago
Remote queue     1 pending / 0 executing
Dropped deltas   0
History gaps     0
Last error       none
──────────────────────────────────────────────
```

Diagnostics report:

1. Extension and supported Pi versions.
2. Endpoint format and TLS scheme (without token/query secret).
3. Config file presence and restrictive permission checks.
4. Whether credentials are configured, never their value or hash.
5. Installation/runtime/current-session IDs (redact by default).
6. Connection state, connected-since, next retry/backoff.
7. Authentication result and protocol/capability compatibility.
8. Last successful heartbeat and durable event ack.
9. Pending outbox entries and bytes, rejected/coalesced/dropped counts.
10. Reconciliation gaps and last completed full snapshot.
11. Remote command queue status and last command error.
12. Last several sanitized diagnostic errors, with timestamps.

Categorize failures (DNS, TLS, HTTP upgrade, auth rejected, incompatible protocol, timeout, queue full, history gap, invalid configuration). Include concrete corrective messages without leaking auth headers or payloads. An endpoint probe is **read-only** and never changes current session or triggers commands.

### 7.2 `/hub-setup`

Interactive setup using supported Pi dialog UI where available:

1. Display current endpoint, status, and whether a token exists.
2. Ask for Hub base HTTPS URL.
3. Ask for token using a masking/secret-capable UI where supported. **Do not echo/store secret in conversation transcript.** If the Pi UI cannot protect entry, direct setup to secure terminal input/installer rather than using a visible chat prompt.
4. Validate syntax and credentials locally; optionally perform a bounded asynchronous server authentication test.
5. Persist using atomic restrictive file writes (`0600` credentials).
6. Explicitly replace old configuration only after validation and user confirmation.
7. Request a non-blocking reconnect by signaling the worker.
8. Show `configured; connecting in background`; don't wait for full history sync.

`/hub-setup` may also expose actions to disconnect, revoke/rebind local installation, and inspect configuration. Remote token revocation is performed in the web UI; removing local credentials does not imply server-side revocation.

**Noninteractive compatibility:** If dialogs are unavailable (RPC/headless), `hub-setup` must return clear external configuration instructions and never hang awaiting UI input.

### 7.3 Command lifecycle

Command handlers may await an explicit local UI prompt or short local file writes because the user invoked the command. They **must not** await indefinite network operations or long history replay. Long checks run in a cancellable background task with clear completion status.

## 8. Extension event capture

At minimum subscribe (where exposed by supported Pi release):

- `session_start`, session switch/fork/new-session lifecycle, `session_shutdown`.
- `agent_start`, `agent_end`, and final settled/idle state when available.
- `message_start`, `message_update`, `message_end`.
- Tool execution start, update, and end.
- Compaction and model/thinking-level change notifications where supported.

Use `message_end` as the final authoritative message snapshot. Use streaming deltas for live UI only; reconcile IDs and deduplicate canonical final messages. Capture local prompts as well as remote prompts. Preserve chronological order, tool-call IDs, content block structure, and usage metadata when available.

The extension must have no dependency on a particular model provider or llama.cpp endpoint.

## 9. Wire protocol

Endpoints:

```text
GET /api/v1/agent/ws      # agent token authentication
GET /api/v1/browser/ws    # authenticated browser session + origin check
GET /api/v1/healthz
```

Use TLS outside loopback. Authenticate agent WebSocket via Authorization header (never `?token=`). All protocol messages include version, runtime/installation identifiers where relevant, monotonic event sequence, and server-issued connection generation/epoch to reject stale connections.

### 9.1 Hello and reconciliation

```json
{
  "type": "hello",
  "version": 1,
  "installation_id": "inst_123",
  "runtime_id": "rt_456",
  "extension_version": "0.1.0",
  "machine_name": "workstation",
  "capabilities": ["prompt", "interrupt", "compact", "session_switch"],
  "active_session": {
    "native_id": "native-session-id",
    "name": "API refactor",
    "cwd": "/home/user/projects/api"
  },
  "last_local_sequence": 152
}
```

Server returns accepted protocol version, runtime epoch, last **durably stored** sequence, desired snapshot/replay cursor, heartbeat policy, and configured max frame size. Missing events trigger replay or explicit history-reconciliation request.

### 9.2 Event

```json
{
  "type": "session.event",
  "version": 1,
  "runtime_id": "rt_456",
  "native_session_id": "native-session-id",
  "sequence": 153,
  "event": {
    "kind": "message.delta",
    "message_id": "msg_abc",
    "content_block_id": "text_1",
    "text": "Refactoring..."
  }
}
```

Server stores canonical events transactionally with unique `(runtime_id, sequence)` and acknowledges the highest contiguous durable cursor. A delta frame may carry multiple coalesced pieces. A `history.gap` event is explicit; it must not appear as a successfully synced transcript until repaired.

### 9.3 Remote command

```json
{
  "type": "command.execute",
  "version": 1,
  "command_id": "cmd_789",
  "target": {
    "installation_id": "inst_123",
    "native_session_id": "native-session-id",
    "runtime_id": "rt_456"
  },
  "command": "prompt",
  "payload": {"text": "Run the tests after the refactor."}
}
```

Extension validates target and capabilities before sending `acknowledged`; then reports `executing`, `completed`, `failed`, or `unknown`. Transport delivery is at least once; command execution is deduplicated by command ID while the runtime retains a record. If the process dies mid-command, server must surface `unknown`, not automatically execute the command twice.

### 9.4 Heartbeats and reconnection

- Bounded ping/pong and stale-link detection.
- Retry with exponential backoff/jitter; do not crash Pi on failed retries.
- Resume event ack cursor and reconcile current session.
- Cancel old connection generation on replacement.
- Any pending prompt stays pinned to exact session identity.

## 10. Remote command execution

The Hub owns the durable queue; Pi performs actual execution. Queue states:

```text
pending -> dispatched -> acknowledged -> executing -> completed
                                            └───────> failed
pending -> cancelled
indeterminate after crash -> unknown (manual reconciliation)
```

- FIFO per session, reorder and cancel while pending.
- One normal remote prompt in flight per runtime, respecting Pi's busy/idle API.
- Dispatch only if the **target session is currently active**.
- Do not automatically switch sessions to satisfy a prompt.
- Interrupt travels out-of-band, ahead of normal prompts.
- Server checks ownership and capability before enqueuing.
- Extension checks exact runtime/session again at execution time.
- A queued prompt submitted while disconnected waits until matching session returns.
- Execute only explicitly allowlisted operations; do not expose generic shell or arbitrary Pi slash command execution.
- Distinguish Hub-level queued messages from Pi's internal user/steering/follow-up mechanisms. Adapter should avoid submitting prompts at unsafe agent-lifecycle boundaries.

Supported MVP operations (only if supported by concrete target Pi version): send prompt, interrupt, compact, create/switch session, select model, adjust thinking level. Advertise exact capabilities and disable unsupported web controls rather than simulating them.

## 11. Rust backend

Recommended layout:

```text
pi-hub/
├── server/
│   ├── src/
│   │   ├── main.rs
│   │   ├── config.rs
│   │   ├── auth/
│   │   ├── api/
│   │   ├── websocket/{agent,browser}.rs
│   │   ├── agents/{registry,presence,reconcile}.rs
│   │   ├── sessions/{service,events}.rs
│   │   ├── commands/{queue,dispatcher}.rs
│   │   └── db/
│   └── migrations/
├── web/src/
├── extension/src/
│   ├── index.ts
│   ├── config.ts
│   ├── protocol.ts
│   ├── events.ts
│   ├── outbox.ts
│   ├── connection.ts
│   ├── lifecycle.ts
│   ├── dispatch.ts
│   ├── status.ts
│   ├── doctor.ts
│   └── setup.ts
├── installer/install.sh
├── Dockerfile
└── compose.yaml
```

Core tables:

| Table | Primary concern |
|---|---|
| `users` | identities, password hashes, role, disabled state |
| `web_sessions` | browser sessions and expiry |
| `agent_tokens` | token verifier, owner, installation, revocation |
| `installations` | stable user-bound Pi enrollment |
| `runtimes` | process generations, connectivity, heartbeat |
| `sessions` | stable identity, display metadata, owner, state |
| `session_events` | canonical events, sequence, timestamps, JSON payload |
| `runtime_cursors` | per-runtime durable ack and gap metadata |
| `commands` | target session, queue order, status, idempotency |
| `audit_events` | auth, security, command and admin actions |

Enable WAL, busy timeout, automatic migrations, appropriate indexing, transactionally durable acks, and periodic retention/compaction of transient events. Browsers subscribe only to sessions owned by authenticated user; check ACL during subscription and every command submission.

## 12. Web interface

**Visual direction:** polished but restrained: dark/light themes, dense session navigation, ample readability, consistent spacing, excellent streaming performance, no decorative dashboards.

### 12.1 Main workspace

Desktop layout:

1. **Sidebar:** installations grouped by machine; active and recent sessions; search/filter; online/offline and queue indicators.
2. **Conversation:** session title, machine/path, model, live transcript, collapsible thinking and tool calls, errors.
3. **Context/queue panel:** runtime health, token/context stats when available, pending commands, reorder/cancel, diagnostics summary.

On smaller screens, collapse sidebar/context into drawers. Preserve draft prompts when changing selected sessions. Virtualize long histories or page older events.

### 12.2 Prompt composer

- Distinguish **Send now** and **Queue** semantics. If Pi is busy, queue by default.
- Show prompt position and status.
- Allow cancel/reorder while pending.
- Clearly identify whether current session is active, inactive, or offline.
- Interrupt available only when current runtime reports it is executing.
- Show reconnection/sync gaps without implying that incomplete history is authoritative.

### 12.3 Installation management

- Create/nickname/revoke tokens.
- Copy install command and instructions.
- See machine, last seen, extension version and currently running Pi instances.
- Token displayed once; web page never persists the token in local storage.

## 13. Security boundaries

Hub access confers the ability to direct a local coding agent that may execute local tools. Treat compromise of a Hub user account or installation token as high impact.

- TLS and strict WSS usage in production.
- Scoped tokens and immediate revocation.
- Argon2id, cookie hardening, CSRF protection, WebSocket origin checks.
- Per-user ACLs on HTTP, event subscription, and command queue.
- Rate limits and maximum WebSocket frame/payload size.
- Structured sanitization of untrusted tool output; no unchecked HTML.
- Never log tokens, complete authorization headers, secret UI input, or full prompt/tool output in ordinary operational logs.
- No arbitrary browser-origin shell execution.
- Protect installer integrity, credential file modes, and update channels.
- Validate HTTPS endpoint and explicitly reject accidental plaintext remote configuration.
- Audit command submissions, login failures, revocations, and administrative actions.
- Diagnostics must redact sensitive identifiers and contain no prompt content by default.

## 14. Observability and troubleshooting

Server metrics/counters: connected installations and runtimes; active sessions; event ingestion rate; ack latency; reconnects; event gaps; queue depth; command failure counts; browser fan-out lag; SQLite failures. Keep logs structured, bounded, and privacy-preserving.

Extension counters: reconnect attempts; successful handshakes; last heartbeat/ack; enqueued/coalesced/dropped events; outbox bytes; resync count; command received/accepted/rejected/completed; last N categorized errors. Display these through `/hub-doctor`, with no requirement for a monitoring platform.

## 15. Delivery sequence

1. **Foundation:** Rust server, SQLite, auth, tokens, Docker, basic web shell.
2. **Extension runtime:** config, installer, asynchronous worker, bounded outbox, strict cleanup, footer state machine, `/hub-doctor`, `/hub-setup`.
3. **Session sync:** native identity, lifecycle events, browser live updates, snapshots/reconciliation.
4. **Remote control:** server command queue, Pi dispatch, interrupt, command status, idempotency.
5. **UI:** searchable grouped session list, chat, queue panel, token manager, polished responsive styling.
6. **Hardening:** reconnect/duplicate/crash tests, secret handling, auth isolation, backpressure benchmarks, release packaging.

Do not defer extension non-blocking guarantees or stale-context safety to the hardening phase; build them into phase 2.

## 16. Acceptance tests

### 16.1 End-to-end

- Two users cannot view or control each other's sessions.
- A user can create a token, install extension, and see the Pi machine online.
- Multiple Pi processes on the same machine appear independently.
- Pi session reopened after restart maps to the original Hub session and transcript.
- Pi local prompts/tool calls/assistant output stream to Hub while Pi remains usable.
- Browser can queue prompts; only matching active session receives execution.
- Browser refresh and Hub restart preserve queue and canonical history.
- Interrupt is delivered ahead of queued prompts.
- Token revocation disconnects the client and blocks future traffic.

### 16.2 Non-blocking extension

- With Hub unreachable, Pi prompt entry, tool execution, and completion remain operational.
- With server ack delayed 60 seconds, no event handler waits for ack.
- With broken DNS/TLS or repeated connection failure, Pi remains stable; footer changes to `offline` or `error`.
- With heavy token streaming, CPU/memory remain bounded; deltas coalesce under backpressure.
- When outbox overflows, canonical history is marked for reconciliation, not falsely `synced`.
- Reconnect after long outage reconstructs canonical conversation or exposes an explicit gap.
- Extension unload/reload closes sockets and timers; no stale-context exception.
- Session switch/new session during active streaming does not publish stale UI updates or route a command to the wrong session.
- Simulated server crash does not crash Pi.

### 16.3 Status and commands

- Footer shows correct states for missing config, connecting, synced, syncing, offline, degraded, invalid token.
- `/hub-doctor` works offline and reports accurate last-known details.
- `/hub-doctor --probe` has a timeout and never changes session contents.
- `/hub-setup` stores credential with safe permissions and initiates connection asynchronously.
- Setup never echoes token in transcript, notifications, diagnostic output, or application logs.
- Headless/RPC setup does not hang on unavailable interactive UI.
- Repeated status changes are coalesced; Pi footer is not spammed.

## 17. Version-compatibility checks before implementation

The installed Pi build is authoritative. Verify these interfaces against the exact package and its public docs/types before committing adapters:

- Extension registration and loading lifecycle.
- `session_start`, `session_shutdown`, session switch/fork, and agent/message/tool events.
- `ctx.ui.setStatus` behavior in interactive and RPC modes.
- `pi.registerCommand` and supported command UI input APIs.
- Safe remote prompt submission, interrupt, compaction, new/switch session, model selection, and thinking level.
- Whether session changes recreate extension instances and invalidate contexts.
- Native stable session identity and history reading/snapshot APIs.

If a capability is not supported, represent it as unavailable in handshake and UI. Do not rely on undocumented internals to satisfy it.

### References

- [Pi extension documentation](https://pi.dev/docs/latest/extensions)
- [Pi JSON event stream](https://pi.dev/docs/latest/json)
- [Pi RPC extension UI](https://pi.dev/docs/latest/rpc-extension-ui)

---

**MVP architectural rule:** Pi execution never depends on Hub availability; the Hub is a synchronized observer and authorized remote controller, not a required runtime dependency.
