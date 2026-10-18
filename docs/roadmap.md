# pi-hub roadmap (agreed 2026-10-18, ledger #65+)

Execution order below. Each item ships alone (commit, deploy, screenshot/CDP
verify) before the next starts. The ledger records user feedback; this file
records the plan and its status.

## 1. Attention cue (unread marker) - client side
Question settled: per-client, not user-level. The server cannot know what a
particular browser looked at; the browser can.

- Watch what the browser already receives: busy true->false transitions in
  the session list.
- A completion marks the session unread when this client was not looking at
  it: tab hidden, or a different view/session selected.
- Seen ledger in localStorage (pi-hub:seen), per device. Opening the session
  or returning to a visible tab holding it clears the dot.
- Violet dot on the sidebar row + browser tab title shows the count
  ("(2) pi-hub").
- v2 candidates, deliberately not in v1: red dot for offline-while-busy,
  favicon badge, subagent-only filtering.

## 2. Transcript search (SQLite FTS5)
- FTS5 content table over event payload text (message/thinking/tool titles),
  rebuilt per session from the chain when missing - the chain is the source
  of truth, so a broken index is a resync, never a migration.
- Per-session search box with jump-to-hit; cross-session "search my
  sessions" later.

## 3. GC + backups
- Sweep already exists for superseded intermediates; add age caps for
  intermediate/presence rows, and archive policy for sessions long idle.
- In-container sqlite3 online .backup (WAL-safe) on a schedule; disaster
  recovery becomes one file, not a podman cp race.

## 4. Security pair, one deploy (contract change)
- Agent WS token via Sec-WebSocket-Protocol, never the URL query.
- Digest-pinned bundles: auto-adopt verifies which bytes, not only that the
  transport was https.
- Both sides deploy together; every runtime reloads once.

## 5. Sync v3 - design doc first
One page: every signal gets a type, a clock, a clear rule, a degrade rule.
Replaces the three patchwork transports (render hints / chain / LWW gauges)
that generated most boundary bugs this month. Doc now, implementation only
after the doc is agreed.

Drafted: `docs/sync-v3-design.md` - three signal kinds (history / gauge /
hint) + commands, one clock and one degrade rule each, and the hint rule
that makes the #42/#48/#50/#51 bug class structural. Awaiting agreement;
implementation has not started.

## 6. Quality-of-life pack
- Keyboard shortcuts (g/s session jump, Esc blur composer).
- Long-press Send on touch = queue (Enter/Alt+Enter equivalent for thumbs).
- Copy link to session in the header.
- hljs trim (bundle weight).

## 7. Project icon
- Pi icon (violet pi on gravel tile) as favicon + png fallback.
- v2 candidate: PWA manifest with the same icon for phone install.
