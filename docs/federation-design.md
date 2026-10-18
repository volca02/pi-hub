# Federation design (PROPOSED)

Date: 2026-10-18. Status: PROPOSED - implementation only after this doc is
agreed. Follows sync-v3-design.md; assumes its kind vocabulary (history /
gauge / hint) throughout.

## The want

Every machine runs its own pi-hub server (served by a governor: a systemd
user service that also spawns pi instances). Today the extension points at
ONE server, so every machine is either fully central or fully dark when that
server is unreachable. Wanted: a laptop that works alone, works better with
its usual peers connected, and pairs N:N with any other hub ("see a session
from the other server too") without any hub being mandatory.

## The load-bearing realization

The hard part is already built. Chain sync v2 made the client the sole truth
and servers interchangeable: worst case is a resync, and the content-addressed
DAG absorbs any arrival order. Sync v3 made the three signal kinds replicate
correctly or not at all:

- history: resend or resync (idempotent, order-tolerant, content-addressed)
- gauge: integer-stamp LWW, replay on reconnect, absent is honest
- hint: lossy by contract; reconstruction is a history problem

A peer hub is, in this model, **just another chain client with a lot of
sessions**. It owns nothing it did not observe. Every property we rely on for
"extension dies / server dies / socket dies" applies unchanged to "peer link
dies": the worst case is a resync. Do not design a new sync protocol. A peer
connect speaks the agent protocol.

## Roles, and who is what

- **pi + extension**: unchanged. One server (its local hub, on loopback).
  Never multi-home the extension; federation is hub-to-hub only. The
  extension stays the only writer of history and of its own presence.
- **hub server**: same binary everywhere. Two roles, both optional per
  instance: `serve` (agents + browsers, what it does today) and `peer`
  (dial out to other hubs). A hub with neither is a laptop waiting for a
  network; a hub with both is the normal laptop case.
- **governor**: process manager. Spawns pi, writes the extension's config so
  each spawned pi targets the LOCAL hub (loopback endpoint), supervises the
  hub itself if wanted. It must NOT sit on the data path.

### Why the governor is not a relay

A governor that proxies the agent protocol must re-implement every future
frame forever - a protocol tax paid on every feature, in the component with
the least test coverage. It also re-couples what v2 deliberately decoupled:
the extension's server must be swappable and dumb; a smart man-in-the-middle
breaks the "any server state is disposable" invariant by owning buffers with
meaning. The governor's proper interface to the hub is the hub's own APIs
(REST/WS) plus environment: spawn pi with `PI_HUB_ENDPOINT=http://127.0.0.1:N`,
read session state from the hub for its own dashboards. If the spawn logic
later wants to live inside the hub binary, it should be an opt-in module of
the server, not a relay.

## Session identity across hubs

`native_id` is already a pi-minted, durable, per-conversation UUID - and chain
entries are content-addressed per session. The join key is:

    origin_hub_id + installation_id + native_id

- `origin_hub_id`: minted once per hub (random, persisted; advertised in peer
  hello). Sessions carry it on replicas. Only the origin writes them.
- Same machine appearing on two hubs is not a conflict: the installation
  identity is per-hub, and replicas are labeled by origin, not merged.

One writer, always: the owner hub (the one the extension is connected to).
Replicas are projections. This preserves the v2 law: no merging, no vector
clocks, no multi-writer history, anywhere, ever.

## The peer link

One authenticated connection per ordered hub pair, dial direction configurable
(laptop dials outward; the always-on hub accepts). It carries, for every
session the dialer OWNS:

- **hello / hello.ok**: unchanged. A peer hello adds `origin` and the owned
  session list (refs advertisement already does this per session).
- **history**: chain frames, unchanged. Per session, same reinit/check/push
  negotiation. A healthy peer link sends refs and silence.
- **gauges**: v3 LWW, forwarded with the origin's stamp intact. Stamps are
  wall-clock-minted at the writer and compared only at the origin/replica
  boundary; ties go to newest arrival - both rules already shipped.
- **hints**: not forwarded. A replica that needs a transcript asks (chain
  check), same as a browser that needs one asks its server.
- **commands**: `command.execute` flows DOWN the peer link toward the owner,
  `command.status` flows back up. The owner executes it exactly as if a
  browser had typed it there - same durable id, same tenancy checks, same
  busy/steer rules. Authority to run a command never replicates.

Loop rule: **only the owner sends a session.** Replicas never forward. N:N
still works - every pair is a direct link - and the topology stays explainable.
Transit relaying (B forwarding A's sessions to C) is explicitly out: it needs
split-horizon, trust transitivity, and a liveness story the owner-only rule
sidesteps entirely. If it ever aches, the fix is a direct link, not transit.

## Browsers: show both as one

Session summaries grow three fields: `origin` (hub id + label), `owned_here`
(bool), `origin_reachable` (bool). The UI joins on them:

- owned here: everything works, today's behavior.
- replica, origin reachable: full transcript (replicated), composer actions
  route over the peer link; latency is one hop, ack/status mirrors show truth.
- replica, origin unreachable: readable, visibly historical ("via archie,
  3h ago"), composer disabled except **deferred commands** (below).

No separate "remote sessions" section - one list, honest per-row state. The
attention dot stays per-client localStorage; federation does not sync it, and
that is already the established semantics.

### Deferred commands (a trap, named)

A command issued against an unreachable origin could sit in the replica's
outbox and auto-execute on reconnect. That is how a stale steer from six
hours ago interrupts a finished conversation. v3 said commands are durable -
durability of the RECORD, not a promise to DELIVER late work silently.
Deferred commands must be visibly parked (a badge, an explicit "send now" or
"discard") before they can touch pi. Default: park and require confirmation.

## Availability math (the laptop case)

- Offline: full control of local sessions; replicas readable and gray. The
  laptop needs nothing from anyone. This is the independence goal.
- Link up: refs and silence. Chain resync only when refs disagree - the same
  negotiation the extension already runs. Health = hello.ok + heartbeats,
  same stale-link sweep (4 intervals).
- Origin dies forever: replicas keep a readable archive forever. Nothing to
  promote by default; "adopt as local" (re-parent origin on this hub) is a
  later, explicit, per-session decision.

## Security

- Per-pair peer token (minted on either side, pasted on the other; same
  token-UX as machines today). Peer hello without it: reject, no partial
  state.
- TLS for cross-machine links; plaintext LAN links need the same explicit
  opt-in flag the extension uses (`allow_insecure`).
- Tenancy does NOT federate in v1. A replica inherits the owner's
  single-tenant view: peers are fully trusted machines (they are - they are
  yours). Peer config maps nothing; if hubs with multiple users ever need
  selective sharing, that is a real feature with its own doc, not a flag.
- Command authority is checked at the OWNER, always. A compromised replica can
  spam commands only as much as a browser of that same owner could.

## Efficiency (the part not yet specified by the ask)

What this design buys before any special effort: one link per hub pair
regardless of session count; delta-only history (chain refs + new entries);
bandwidth that goes to zero when idle. Storage has a real lever too: on a
replica, `session_events` is a projection of the chain - a browse-only hub
can keep chain entries + gauges and rebuild event rows lazily. Say the word
and the remaining efficiency concern can be checked against this model
explicitly rather than guessed at.

## What is genuinely new work

1. Origin columns + origin-aware summaries/queries (small; schema + SQL).
2. Peer connection module: dial/accept, per-peer outbox, forwarding rules
   (medium; reuses connection machinery conceptually, not code-for-code -
   the server side is new, the wire language is old).
3. Command routing: execute down, status up, same lifecycle ids (small).
4. Peer pairing UI + token minting (small).
5. Web: origin chips, reachable/gray states, command routing wiring, parked
   commands (medium, visible).
6. Governor: spawn pi with loopback hub endpoint; supervise hub; (already
   mostly out of this repo's scope - an example unit file is the deliverable).

## Non-goals, restated plainly

- No multi-writer merge. Ever. (v2's law, one level up.)
- No transit relay in v1.
- No multi-user selective sharing in v1.
- No attention sync.
- No extension changes at all.
- No new sync protocol. There is one protocol; hubs now speak it to each
  other.

## Agree checklist

- [ ] One writer per session (owner); replicas never write, only route and
      read; "adopt" is explicit and rare.
- [ ] Peer links carry the existing agent-protocol dialect with `origin`
      added; only the owner sends; only direct links; no transit.
- [ ] Commands against unreachable origins park visibly - nothing
      auto-delivers hours-late work into a live conversation.
- [ ] Governor stays off the data path: it spawns and configures, it does
      not proxy.
