# Federation build plan (DETAIL)

Date: 2026-10-18. Status: **phases 1+2 SHIPPED server-side** (see
"As implemented" at the end); phases 3-4 next. This doc is the file-level
map; the design doc owns the WHY, this one owns the WHAT and WHERE.

Invariant carried through every phase: **one writer per session (its owner
hub); everyone else is a projection.** Every task below either builds a
projection, routes to the owner, or enforces that boundary.

## Phase 0 - local hub per machine + governor contract (no code)

Goal: every machine runs a loopback hub; the governor spawns pi pointed at it.

- `docs/governor.md` (new): the contract.
  - hub runs as `pi-hub-server serve --bind 127.0.0.1:<port>` under a systemd
    user unit (example unit file included; `Restart=on-failure`, state in
    `~/.local/share/pi-hub/`).
  - governor spawns pi with `PI_HUB_ENDPOINT=http://127.0.0.1:<port>` and
    `PI_HUB_TOKEN=*** env (the extension already prefers env over config).
  - governor reads hub state through REST with a cookie or its own token; it
    never proxies protocol traffic.
- Extension/server: nothing changes. If pi starts before the hub, the
  extension's outbox + backoff absorbs it (already true).

## Phase 1 - identity, schema, origin-labeled summaries

Server only; single-hub behavior unchanged (`origin = ''` means local).

- `server/migrations/012_federation.sql`
  - `INSERT INTO meta(key, value) VALUES('hub_id', <hex>)` once at startup
    (meta table gains `key TEXT PRIMARY KEY, value TEXT` if absent; hub_id
    minted with the same rng as runtime ids).
  - `ALTER TABLE sessions ADD COLUMN origin_hub_id TEXT NOT NULL DEFAULT ''`
    (empty = owned here; non-empty = replica of that hub).
  - `CREATE TABLE peers (hub_id TEXT PRIMARY KEY, label TEXT NOT NULL,
     endpoint TEXT, direction TEXT CHECK(direction IN ('dial','accept')),
     token_hash TEXT NOT NULL, state TEXT
       CHECK(state IN ('disabled','connecting','up','down')) DEFAULT 'disabled',
     last_seen_at TEXT, owner_user INTEGER REFERENCES users(id))`
    - v1: one owner_user per peer = the single local viewer of that peer's
      replicas ("peers are your own machines" trust model).
  - `CREATE TABLE peer_outbox (peer_id TEXT, seq INTEGER, type TEXT,
     payload TEXT, created_at TEXT, PRIMARY KEY(peer_id, seq))` +
    `meta('peer_last_acked.<id>')` - the same durable-ack pattern as agent
    outboxes; nothing enters a peer's outbox except what a peer acked.
- `server/src/lib.rs`: `AppState.hub_id: String` (load-or-mint in `db.rs`).
- `server/src/http.rs` session summary: add `origin` (hub_id, empty=local),
  `origin_label` (peers.label or the local label), `origin_reachable`
  (owned-here: true; replica: peers.state == 'up').
- Tests: summaries default to local everywhere; peers CRUD endpoints
  (`GET/POST/DELETE /api/v1/peers`, mint/reveal token once like machine
  tokens).

## Phase 2 - the peer link (dial side, push-only)

The link is a WS the dialer opens: `GET /ws/peer?token=<peer-token>`.
Wire dialect = the agent protocol's frame shapes, with routing keys.

- `server/src/ws_peer.rs` (new, ~ the size of ws_agent.rs):
  - `peer.hello` out: `{v, type:"peer.hello", hub_id, label,
    sessions:[{native_id, path, cwd, name, tip, entry_count}]}`
  - `peer.hello.ok` in: `{accepted_hub, sessions:[{native_id, need:
    "silent"|"check"|"reinit", server_tip}]}` - ref negotiation is literally
    `chain.check` per session; silence is the healthy reconnect.
  - Upstream frames (dialer -> acceptor), all carry the routing triple
    `(origin_hub_id, native_id)`:
    - `chain.push` - body unchanged. Acceptor replays it through the SAME
      `chain::apply_push`, against a session row whose
      `origin_hub_id = <remote hub_id>`.
    - `gauge` - into the same gauge engine. **Runtime namespacing:** the
      acceptor stores these rows under `runtime_id =
      "<remote_hub_id>/<runtime_id>"`; that string never dials us, so
      detach/boot sweeps can never clear a peer's presence - presence
      staleness across a dead peer link is handled by `origin_reachable`,
      not by the sweeps.
    - `event` - live/hint frames; stored with the namespaced runtime; hints
      obey v3 (lossy, never re-requested).
    - `heartbeat` / `heartbeat.ok` - liveness of the LINK (per-link, not per
      hub_id), stale sweep reuses ws_agent's 4-interval pattern.
  - Downstream frames (acceptor -> dialer):
    - `peer.command` `{command_id, native_id, command, payload, user}` - the
      owner validates (its own tenancy = its owner_user), executes through the
      existing dispatch path against its real runtime, and acks with the
      normal `command.status` upstream. Command ids are minted at the
      requesting hub, prefixed `<hub_id>/` so they cannot collide.
- `server/src/peer.rs`: dial loop (tokio task per `direction='dial'` peer),
  reconnect with the same jittered backoff as the extension, outbox drain
  (`peer_outbox` -> wire -> ack -> trim), state machine updates +
  `broadcast_session` for every replica touched by a link transition
  (reachable true/false), which is what grays/un-grays the UI.
- **Loop rule enforcement** (the whole anti-cycle design is two checks):
  1. only sessions with `origin_hub_id=''` (owned here) are ever pushed to a
     peer, and only to the peer's link;
  2. `peer.hello` with `hub_id == self.hub_id` or an already-`up` different
     ip pairing is rejected; acceptor never echoes replicas back downstream.
- Ingest guard (`ws_agent.rs`): a frame naming a session with
  `origin_hub_id != ''` is rejected - replicas are not writable by agents.
  This check is what makes "one writer" enforceable at the only ingress.

## Phase 3 - command routing + reachable semantics

- `dispatch.rs` / `h_command`: if target session `origin_hub_id != ''`:
  - peer state `up` -> insert local command row (state `routed`), enqueue
    `peer.command` into `peer_outbox`, return 202; owner's `command.status`
    frames update the local row (they already carry command_id + status).
  - peer state not `up` -> 503 `{error:"origin_unreachable"}`. The web
    renders "archie is offline - this session lives there" and does NOT park
    anything yet. Parking is explicitly Phase 4 (the design doc's named trap).
- `command.status` handling on acceptor side (`peer.rs`): update local row +
  broadcast to browsers, reusing the existing command fanout.

## Phase 4 - parked commands + web integration

- Web (`types.ts`, `hubstore.ts`): `origin`/`origin_label`/`origin_reachable`
  on SessionSummary. One list, per-row truth:
  - owned: today.
  - replica + reachable: composer enabled; steer/queue/interrupt route
    through Phase 3; a small origin chip in the header and sidebar
    (`via <label>`) so "where does this run" is never a guess.
  - replica + unreachable: transcript readable (it is local data), composer
    replaced by the parked-command affordance:
    - Park stores a durable local command marked `parked`; it NEVER
      auto-sends. The row shows "1 parked command - Send now / Discard".
      Send-now = same path as Phase 3 `up` case; discard = local cancel.
      This is the explicit-confirmation rule, not a policy flag.
- `SessionJump`: origin chip in the overlay rows.
- Parked list survives reloads (it is a durable row, and reload is a browser
  refresh, not a hub refresh).

## Phase 5 - deferred, each needs its own doc first

- Adoption ("re-parent"): origin hub gone forever; copy flips
  `origin_hub_id=''` and re-mints the local chain from the replica DAG.
- Selective sharing for multi-user hubs (peer users_map beyond 1:1).
- Transit relaying (split-horizon; trust transitivity; liveness).
- Cross-hub search: FTS is per-hub and disposable (established); federated
  search = fan-out query + merged snippets, later.

## Test matrix (test-first, as always; `server/tests/federation.rs`)

Two in-process hubs in one test (`Srv::start` twice, own sqlite each, own
hub_id), fake extension on A, fake browser REST on B:

1. replication appears: session on A (chain push) shows on B's
   `/sessions` with origin=A, reachable=true; events queryable; FTS on B
   finds it (triggers already do this for free).
2. routing: `POST /sessions/<replica>/commands` on B while up -> fake agent
   on A receives `command.execute` via its normal WS; status acks land on
   B's command row (state transitions asserted).
3. one writer: fake agent on B trying to write to the replica session ->
   rejected (ingest guard); chain.push replayed from A is idempotent
   (content-addressed; re-apply = zero inserted rows).
4. link death: drop A's link -> B's summary flips reachable=false, sessions
   remain listed+readable; gauges stop updating (documented staleness).
5. resync: A reinit push after fake data loss on B -> B rebuilds silently
   (same chain semantics as an extension resync).
6. loops: A peers B, B peers A both as dial+accept -> no duplicated rows,
   no echo storms (loop rule asserts: B never pushes rows with origin=A).
7. auth: agent token rejected on `/ws/peer`; peer token rejected on agent
   `/ws/agent`; hub_id=self rejected.
8. gauges: busy gauge flows A->B and projects B's busy column; stale-stamp
   rejection works across the link (engine is shared, so mostly a plumbing
   test - keep it anyway).

## Config surface (new env, per the README table)

- `PI_HUB_HUB_ID_FILE` (default: beside the db; minted once)
- inbound: peer tokens minted via Settings > Peers (accept direction);
- outbound: add a peer by endpoint + token (dial direction).

## Ship order and receipts

| Phase | Delivers | Visible to user |
|-------|----------|-----------------|
| 0 | governor + local hub docs | laptop pi works with or without archie |
| 1 | schema + origin fields | summaries honest; nothing dials yet |
| 2 | link + replication | laptop sessions readable on archie, gray-able |
| 3 | command routing | steer the laptop from the phone, via archie |
| 4 | parked commands + UI | whole UI is federation-shaped |

Each phase ships green (all existing suites + the new matrix rows for that
phase) and alone. Nothing in phases 1-4 changes agent or browser wire shapes
except additive fields, so machines mid-update stay correct - the same
transition discipline that made sync v3 boring to deploy.

## As implemented — phases 1+2 (2026-10-18, ledger #80)

Server-side replication is live-tested (tests/federation.rs, two hubs in one
process). Status: Phase 1 done, Phase 2 done (protocol evolved), Phase 3+
not started. Deltas from the plan, each proven by a failing test first:

- **hub_id lives in the `meta` table**, not a file: one fewer moving part,
  and it travels with `VACUUM INTO` backups automatically.
- **The dialect is symmetric refs/want/push**, not hello-time ref
  negotiation + push-only. Both directions of a link advertise refs of
  sessions *this hub owns* (`origin_hub_id = ''`); a hub answers `want`
  with descendant-or-reinit pushes; `push.ack` closes the loop. Dial vs
  accept decides only who connects and who authenticates. Consequences
  that the plan's one-shot negotiation would have missed:
  - no persistent outbox needed: a link that reconnects converges via
    refs comparison (worst case reinit), the same law as chain sync v2;
  - N:N pairs need no routing table - every link independently converges
    and the origin rule means replicas can never be re-served (f_refs test).
- **Freshness** rides `broadcast_session`: every local change signals a
  debounced (250ms) touched-refs frame; a 25s full-refs ticker is the
  backstop. The wake value of that signal must be inserted into the
  touched set - dropping it made isolated changes (a lone busy gauge)
  wait for the ticker (caught by the LWW test, fixed same day).
- **Peer installation rows** (`peer_installations`) carry replicas under
  the existing (installation_id, native_id) uniqueness; machine agents
  cannot resolve replica sessions (`session_for_native` filters
  origin), and `upsert_session` refuses replica rows outright.
- **Auth**: peer secrets are `phpeer_...` tokens, hashed like machine
  tokens, verified only against `peers.token_hash` (`/peer/ws`). Dial
  rows store the pasted secret; accept rows only the hash, shown once.
- **One live link per pairing**: a second upgrade gets 409. Self-links
  (same hub_id) are refused before binding (f_auth test covers 401 + self).
- **Reachability honesty**: summary carries `origin_hub_id`,
  `origin_label`, `origin_reachable` (peers.state == 'up'). Killing the
  peer's real socket grays replicas within a poll (f_gray test kills a
  TCP relay, because aborting axum's accept loop does not close
  established connections - fake link-loss tests the fake).
- sqlx sqlite trap: `query_scalar::<Option<String>>` decodes a NULL TEXT
  column as `Some("")`; one-tuple `query_as` decodes NULL correctly.
  A phantom `base: ""` turned every reinit want into a rejected
  fast-forward push. Use tuples for nullable scalars.

Config surface implemented so far: nothing new (hub_id needs no env);
`GET/POST /api/v1/peers`, `DELETE /api/v1/peers/{id}`, `GET` returns
state/last_seen for the UI. Settings > Peers page is Phase 4 work.
