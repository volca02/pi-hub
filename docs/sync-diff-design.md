# Sync reconciliation: git model (design pillar)

Date: 2026-10-16. Status: IMPLEMENTED (server chain.rs + extension chain.ts,
verified by unit tests and the interop/selfheal harnesses). Replaces the repair heuristics
(needs_snapshot flags, foreign-runtime rule, gap detection, empty-snapshot
guard, resync-paused counters). Read before adding any "send X now" case.

User directive: do not invent a digest scheme - use what git does. We may
lose efficiency; the point is we can reliably tell what is missing.

## The problem this solves

Neither side can answer "what is missing?". The only repair primitive is a
full `history.snapshot`. Every observed desync and spin comes from that.

Evidence (2026-10-16):
- `seq` is per-runtime; `runtime_id` is random per process start. After a
  restart the server cursor (`runtimes.last_seq`, index
  `(runtime_id, sequence)`) describes a dead entity. Cross-restart
  comparison is impossible by construction.
- Deadlock in `/tmp/probe-server.log`: seq hole -> server holds cursor ->
  client resends snapshot -> server rejects ("empty history.snapshot would
  erase transcript") -> client retries on timers forever. CPU burns,
  transcript never heals.
- "Even after reload that session is not synced": reload = new runtime;
  everything the server knew about delivery is keyed to the dead one.
- "Terminal shows different state than web": `agent.state` is fire-and-forget
  with no ordering; after flapping the newest row is arbitrary.

## What git gives us, and pi already has

A pi session file IS a git repo:
- entry `{id, parentId}` = commit (pi ids are random 8-hex, not content
  hashes; the parent chain is still the identity - fine for negotiation).
- append-only JSONL = object store; `getBranch()` = `git log`.
- The branch tip entry id = the ref.

Git semantics to adopt verbatim:
1. **Refs, not counters.** The session's durable identity is its tip entry
   id. The server stores one ref per session. `runtime_id` and per-runtime
   `seq` stay transport-only (ack bookkeeping inside one connection).
2. **Ref advertisement at connect.** Client hello carries
   `{native_id -> tip_id, entry_count}` for live sessions. Tip equal ->
   nothing to do (the O(1) common case, like `git fetch` on a fresh clone).
3. **Have/walk negotiation on mismatch.** Server doesn't know the tip:
   client walks parentId backwards from its tip, sending ids (git's "have"
   list). First id the server recognizes = merge-base. Append-only means
   this is normally one hop: the server's stored tip. Bounded walk depth,
   then fall back to sending the whole branch tail as fresh entries.
4. **Fast-forward push only.** Client sends entries in (base, tip] as
   canonical events, each carrying `(id, parentId, payload)`. Server applies
   only when `parentId == current tip`, then advances the ref. Out-of-order
   or hole -> "not fast-forward" reply -> renegotiate via the walk. No
   cursor, no gap table, no held-ack retry loops.
5. **Rewrites are non-fast-forward, not corruption.** Fork/undo/edited
   branch = new ids after the fork point; the walk finds the base
   naturally. Server takes the client's branch as authoritative (the client
   is the working tree), marks replaced entries as superseded, keeps rows
   (git never erases objects). Transcript reads follow the ref chain.
6. **Optional content check.** Payload carries one hash field per entry;
   same id different hash is impossible with random pi ids, but the field
   costs nothing and catches mapping bugs. This is the only "digest" in the
   design.
7. **State is `git status`, not history.** busy/idle/model is a volatile
   channel with a monotonic (runtime_gen, stamp); on connect the server asks
   for one authoritative snapshot before trusting stored state. Connection
   errors are their own field, never merged into state rows.

## Hierarchy (how differences get called out, git terms)

- L0 installation: ref advertisement list. Which sessions differ at all.
- L1 session: tip id + count vs stored ref. Identical or needs fetch?
- L2 entry: have-walk finds the base; the missing set is exactly
  `(base, tip]` as ids. No ranges or counters to keep in sync.
- L3 payload: entry content moves only when its commit is pushed; optional
  hash verifies the box.

## Hard rules

- A repair never re-arms itself without a new negotiation round. Timers that
  resend rejected payloads are the bug class (oversize-attempt counters,
  stalled-retry pumps, snapshot-resync races all die here).
- Nothing durable keyed on runtime_id or per-runtime seq.
- Destructive transcript rewrite does not exist: applying entries is
  ref-advancing; erasing requires explicit user action (archive).
- Negotiation is pure and bounded: walk from `getBranch()` (plain entries),
  depth-capped, never the same input twice per round, never from a retained
  ctx.
- One path for all repair: live-stream hole, restart, and fork all resolve
  through "negotiate base, push (base, tip]". Snapshot becomes just the
  degenerate case: base = root, push everything.

## Code mapping

Server (`session_events` already per-event rows):
- store `entry_id`, `parent_id`, `payload_hash` per applied entry; add
  `tip_entry_id`, `entry_count` to `sessions` (the ref).
- hello: compare advertised tip; else mark session `needs-negotiation`.
- new frames: `ref.report` (advertisement), `have` (walk chunk),
  `entries.push` (fast-forward attempt), `ff.result` (ok/new-tip/reject).
- delete gap/needs_snapshot/foreign/empty-guard branches in ws_agent.rs and
  events.rs.
- keep (runtime_id, sequence) event acks exactly as transport-local liveness.

Extension:
- `chain.ts` (new): pure functions over `getBranch()` -> tip id, count,
  parent map, `rangeAfter(baseId)`, walk-from-tip generator. Unit tests on
  a fake branch (linear, fork, undo).
- lifecycle.ts: hello carries ref.report; respond to need-negotiation with
  have-walk then push; remove snapshot retry machinery (keep a push-everything
  helper for cold sessions, which is the snapshot re-expressed as a push).
- events.ts: canonical entry events carry (id, parentId).

Web:
- transcript renders ref chain; badge from state channel stamps; hover
  resync = "force renegotiate".

## Acceptance tests

- interop-check: no empty-snapshot retries; mid-stream kill heals via one
  renegotiation; frame cost proportional to missing tail.
- selfheal-check: restart -> tip mismatch -> one have-hop (server tip) ->
  push (base, tip]. Assert stored ref equals client tip and chain walk on
  server yields identical ids.
- Fork/undo: rewrite branch client-side -> server ends with client chain,
  superseded rows flagged, no erasure.
- Zombie runtime (stale connection): its push carries a tip that is not a
  descendant of the current ref -> non-fast-forward, rejected. Two runtimes
  cannot interleave transcripts.

## Garbage collection (later, once the ladder is stable)

The chain model makes the server side collectable like git's gc:
- Roots ("keep-alive hashes"): all entry ids reachable by walking parent_id
  from every session's current ref (tip). Mark-reachable, sweep the rest.
- Sweep targets: `superseded` rows, orphaned chain entries from dead forks,
  rows of erased sessions past retention.
- A slow background worker (nightly is fine; bounded batch per pass, e.g.
  delete 10k rows per transaction, never hold the write lock hot).
- Failure mode is benign by construction: if GC drops something still
  wanted, the client is the source of truth and the next chain push re-sends
  it. Worst case is a resync of some entries. That is the whole reason this
  is safe to run as a dumb mark-sweep with no leases.
- Until then, retention_prune (events.rs) is the only reaper; keep its
  existing invariant of never pruning ref-reachable entries.
