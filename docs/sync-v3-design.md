# Sync v3: every signal has a kind, a clock, and a degrade rule

Date: 2026-10-18. Status: SERVER IMPLEMENTED (gauge engine, gauge frames,
presence lifecycle, queue coalescing - see `tests/sync_v3.rs` for the
executable version of the checklist). Legacy vocabulary stays accepted;
extension and browser migrate in the next releases. Builds on `sync-diff-design.md` (the git model, implemented as chain
v2); v3 does not replace the chain, it finishes the job by giving every other
signal the same explicitness. Read `sync-diff-design.md` first.

## The problem in one sentence

Three transports grew up patchwork - render hints, the chain, and gauges
smuggled inside events - and every boundary bug this month (busy stuck after
detach #48, queue lost on flap #51, vanish #42, `$?` corruption #55, seq
deadlocks) came from a signal whose kind, clock, or loss behavior was never
written down.

## The model

Every value that crosses agent -> hub -> browser belongs to exactly one kind.
The kind determines its clock, its delivery rule, and - most importantly -
its degrade rule: what happens when it is lost, delayed, or duplicated.

| kind | clock | delivery | degrade rule |
|---|---|---|---|
| **history** (chain entries) | position in the session's DAG (parent chain) | durable, at-least-once, fast-forward only; server is a cache of the client's branch | resend; worst case full resync; the client is the source of truth, always |
| **gauge** (busy, queue digest, context/model) | explicit numeric `stamp` (epoch ms), LWW | latest value per key, replaced not appended; hub persists the newest so cold readers can be re-fed | any loss is healed by the next publish or by the hello re-publish; startup sweep resets presence gauges to "idle" because nothing runs without a live connection |
| **hint** (deltas, tool progress, typing ticks) | none (monotonic seq is transport bookkeeping, not a clock) | live fanout only where cheap; persisted rows are a convenience window, superseded rows get swept | permanent loss is acceptable BY DEFINITION - see the rule below |
| **command** (hub -> agent) | durable `command_id`, append-only status transitions | hub-side ledger, at-least-once delivery, client dedupes by id | expire / cancel are first-class states; a duplicate is a no-op |

**The hint rule (the load-bearing one):** a hint must be redundant. Any
information it carries must be reconstructible from history + gauges by a
reader that saw zero hints. If a payload is only ever sent as a hint, it is
misfiled: promote it to history or a gauge. (#42 - vanished tool cards - was
exactly this: real content was carried only by the flaky transport.)

**The gauge rule:** a gauge payload without a numeric stamp is invalid; the
server rejects it rather than trusting arrival order. TEXT stamps sort wrong
and wedge gauges forever (fixed by startup migration, #50's second half).
Gauges are compared, never replayed as events.

**The history rule:** ids that identify durable things (entry ids, message
ids) are opaque and client-minted; transport counters (`seq`, runtime_id)
must never be used to decide durable content - they die with the connection
(#sync-v1 postmortem: they did).

## The full signal inventory

| signal | kind | notes |
|---|---|---|
| messages, thinking, tool start/end, user prompts as seen by pi | history | chain entries; the 8KB cap + `capArgsJson` keep payloads valid JSON, never sliced |
| `agent.state` busy bit | gauge | stamp = busy_stamp; server detaches clear + boot sweep; browser never derives busy from hints |
| `agent.queue` digest | gauge | stamped LWW + persisted mirror (008) so cold readers see the last truth while busy |
| model / cwd / context meters | gauge | persisted on session rows, re-published at hello |
| `message.delta`, `tool.update` | hint | lossy by design; supersede-sweep keeps the newest per target; final content arrives via history |
| history.snapshot | history (bulk) | the resync primitive; only ever a full branch tail, never "repair by merge" |
| prompt/interrupt/... commands | command | durable queue both directions; hub never queues prompts for the agent (pi's queue is the only queue) - queued *visibility* (#45) is a gauge, not a queue |
| browser live tail | hint fanout | browser reconnect => refetch REST + gauge replay, never hint replay (#65 lesson) |
| unread/attention | browser-local | per-device localStorage; the server cannot know what a tab looked at, so it must not try |

## What changes in code (small, because v2 got the hard part right)

1. **Protocol vocabulary**: replace `class: canonical|intermediate|presence`
   with `kind_class: history|gauge|hint`; gauges become their own frame type
   (`{type:"gauge", key:"busy", stamp, payload}`) instead of pretending to be
   events. One migration; both classes accepted during transition.
2. **Server gauge store = one table** (`gauges(session_id, key, stamp, value,
   updated_at)`), absorbing the ad-hoc `sessions.busy*`, `queue_json` mirror,
   and context columns. Startup sweep = "delete presence gauges", not
   bespoke UPDATEs. Cold-reader replay = SELECT, not event synthesis.
3. **Hint persistence becomes opt-in per kind** and lossy by contract: hints
   may skip rows under pressure without any client ever noticing (the client
   cannot tell, because of the hint rule).
4. **Browser reconnect recipe (one path):** refetch sessions + current page,
   read gauges endpoint, resume live fanout. Same recipe regardless of why
   the socket died - this is the rule that makes the #48/#50/#51/#65 class
   of bugs structurally impossible on both sides.
5. **Doctor/interop checks per kind**: history (walk a branch), gauge (stamp
   ordering), hint (pressure drop), command (dedupe + expire).

## The eventual-consistency contract

While connected, everything converges within a frame. During a partition the
model degrades on purpose, and each kind states what "eventually consistent"
means for it:

- history: the hub shows the newest prefix it has, plus the "history
  incomplete" gap marker while behind; when the agent returns, the chain
  fast-forwards or resyncs - convergence is automatic and the UI's stale
  rows are a prefix of the truth, never a contradiction of it.
- gauges: the hub keeps showing the last stamped value; staleness is visible
  because presence gauges die at the startup/detach sweep (busy=false is the
  honest idle, not the last memory of busy). When the client returns, its
  newest-stamp publish wins, and reconnects re-publish everything anyway.
- hints: they simply stop; nothing accumulates to catch up on, by the hint
  rule. The final state arrives as history when the partition heals.
- commands: the ledger holds them durably and delivers at-least-once on
  return; the sender watches status transitions, not transport luck.

The honest limit: eventual only holds while the source of truth exists. A pi
process that dies for good leaves the hub with the last durable prefix - that
is archival, not convergence. Unread/attention is per-device by design and
converges to nobody; that is correct, not a gap.

## Non-goals

- Exactly-once anywhere: at-least-once + idempotent ids everywhere.
- Multi-writer merge / CRDTs: one writer per session (its pi); the hub is a
  cache + fanout, the client is the source of truth.
- Ordering between kinds: there is none, and any consumer that needs order
  between a hint and history is reading the wrong kind.

## Agree checklist (before implementation starts)

- [x] hint rule adopted for the one gauge that violated it: `agent.queue`
      rows below the live gauge stamp are deleted at ingest - no signal
      survives solely as a hint. (Remaining hints: deltas/tool.update, which
      history reconstructs.)
- [x] gauges got their own frame (`type:"gauge"`) + `gauges` table with an
      integer-stamp CHECK; busy/queue columns are maintained as projections.
      `gauge::snapshot()` is the future `GET .../gauges` shape.
- [x] browser reconnect = refetch + summary(broadcast) replay, codified in
      the contract; agent side: presence re-publish on every fresh connection
      (already shipped) now actually lands, because boot/detach clear the
      gauges it re-publishes into.
- [x] transition decision refined in implementation: class is derived
      server-side from `kind` (a client-declared class was never trusted),
      so no `kind_class` vocabulary ships - clients send the right frame
      type (`event` vs `gauge`) instead of asserting what it is.
