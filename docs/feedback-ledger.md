# Feedback ledger

Every item the user reported, with honest status. "verified" = checked
against a local build; "field" = needs the deployed hub (192.168.1.254 /
pi.dev) or their real phone to confirm. Nothing ships until the server
binary is redeployed (web dist is baked in; extension copy refreshes per
machine).

## Sync / reliability

| # | report | status |
|---|--------|--------|
| 1 | web shows "agent idle" while terminal session is active | fixed — stamped presence (agent.state.busy + monotonic stamp, last-write-wins), exposed as `session.busy`; field check pending on live runtime |
| 2 | "connection replaced by newer runtime connection" storm | fixed — socket identity guard + hello replacement (commits 0fbabc6, a0721d9, earlier today) |
| 3 | extension busy-spins one CPU on live sessions | fixed by construction — snapshot/needs_snapshot re-spool machinery removed with chain sync; field check pending |
| 4 | session still not synced even after reload | fixed — chain sync v2 (refs + have-walk + fast-forward push); verified: unit tests + selfheal/interop harnesses + web transcript on local build |
| 5 | runtime health panel: technical, not user-facing | removed; data stays in /hub-doctor + API |

## Mobile / composer UX (phone feedback, live dev server)

| # | report | status |
|---|--------|--------|
| 6 | "layout does not work on mobile" | fixed — dvh sizing, drawer self-close bug, 16px inputs, 34px touch targets, safe-area, overscroll; verified headless 390×844 + **confirmed usable on real phone 2026-10-16** |
| 7 | queued messages not visible in transcript | fixed — hub-side "⏳ queued · #n" echo bubbles with cancel; verified headless; phone-confirmed |
| 8 | Send now vs Queue makes no sense — make it one send op | fixed — single Send; server already queued automatically (both old buttons posted the same command) |
| 9 | Interrupt belongs with the generation flow, not text entry | fixed — ■ stop in session header, only while generating |
| 10 | left panel needs floating open/close on its right edge above center | fixed — ‹/› edge tab; drawer on phone, persistent collapse on desktop; phone-confirmed |

## Deferred / open

| # | item | status |
|---|------|--------|
| 11 | server-side GC: ref-reachable marking, sweep superseded/orphans | deferred by agreement; design in docs/sync-diff-design.md "Garbage collection" |
| 12 | iOS keyboard behavior, safe-area, login page on real device | not verifiable headless — needs their phone feedback |
| 13 | legacy badge "history gap" / "6rt ⚠" in sidebar (dead for chain runtimes) | open — harmless; sweep when legacy path is deleted |
| 15 | phone showed stale app ("no difference, same buttons") | fixed — SPA shell now sent with `Cache-Control: no-cache`, hashed assets immutable; server had no cache headers so browsers served cached index.html forever. One cache-busted open needed (?v=2) |
| 16 | switching to a session showed only the latest thinking block, no prior context | fixed — NOT an extension-reload issue: DB had all 130+ messages (verified on deployed db). GET /events paged raw rows; 20k legacy delta rows buried the history. Server now pages content rows + ≤600-row streaming tail, returns has_more; web uses it. Unit tests cover windowing |
| 17 | "Details" button wasted a toolbar line on mobile | fixed — row deleted; details drawer gets a right-edge floating tab mirroring the sessions tab; ws state already in header badge |
| 18 | agent replies looked like tool calls; wanted visual separation + syntax highlighting + nice diffs | fixed — assistant = plain block with indigo left accent (no card); tools = distinct tinted box; highlight.js (lib/common) in markdown code blocks, tool args/results, JSON; unified diffs (```diff blocks and diff-looking tool output) rendered with red/green/violet line coloring. Bundle 292→463KB raw (147KB gz) |
| 19 | pi-style diffs: full-line bars were jarring; pi console is digestible | fixed — DiffView rebuilt on pi's own recipe (read its diff.js): no background bars, colored foreground per +/- line, dim context, line-number gutter from hunk headers, jsdiff word-level inversion on 1:1 changes |
| 20 | archie install broke: `Cannot find module './chain.ts'`; machine showed as UNKNOWN | fixed — installer's hardcoded FILES missed the new module. Three layers: FILES includes chain.ts; server serves GET /api/v1/ext/manifest from the embedded file set; installer prefers the manifest (future modules can't be missed). "UNKNOWN" was the same bug: broken load → no hello → hub never got hostname. archie copy repaired directly |
| 21 | "still happening": web agent idle vs terminal generating | diagnosed + improved — logs proved that session runs the OLD extension (snapshot re-spools + epoch churn = legacy path only). The "agent idle" seen was a stored presence row in the transcript, stale history rendered like live status. Presence rows no longer render (only connection errors, which clear on recovery); live state lives in the header badge, which correctly showed "generating" |
| 22 | tool call raw JSON hurting eyes; wanted pi-client-style filters | fixed — web/src/lib/toolformat.ts mirrors pi's own TUI renderers (read from its source): bash `$ command`, read `path (from line x)`, edit `path` + synthesized unified diff, write `path` + highlighted content, grep/find/ls one-liners; collapsed by default with status + preview (`1 edit · −1 +1`, last output line); JSON only for unknown tools. Root cause of missing titles: chain tool.end entries lacked args (pi stores them on the assistant entry) — ChainIndex now copies toolCall arguments onto tool.end; test added; extension copies refreshed |
| 23 | "the JS-side filters for common tool calls are a must" (harness tools still JSON) | fixed — toolformat.ts now covers this pi build's whole tool set (enumerated from the live instance): search_codebase, open_source, expand_symbol, web_search, fetch_content, source_check, Agent, SubagentWorkflow, session/knowledge/memory tools, kb_read, mcp, … each gets a one-line title from its primary argument; unknown/MCP/future tools get `name: primary-value` + summarized `key = value` arg lines — the raw JSON blob is now unreachable in the UI. Two plumbing bugs found on the way: transcript toolEnd dropped the args field, and the mobile-shot click selector missed details/summary |
| 24 | right panel is "debug crap + archive button" — get rid of it | removed — ContextPanel deleted (context-usage telemetry, duplicate queue list, raw session ids); transcript is full width at every size; the only keeper, archive/unarchive, is now a quiet header button on the session; right-edge mobile tab gone; verified rendered at 390 and 1280 before shipping |
| 25 | "queued follow-ups still not showing, even after reload — visible in console" | fixed — the hub's queue deadlocked: one in-flight command per runtime, completion only via command_id-tagged message.end, which chain mode never sends (and auto-compaction swallowed the one chance). My session became proof: cmd stuck `executing`, four prompts `pending` behind it. Hub-side queueing deleted: dispatch_session now flushes the whole pending list to a connected runtime (pi queues follow-ups itself and shows them in its terminal); completion is proven by the consumed user message (chain `message.end role=user` / live message.end text-matched against command payload.text — works with old extensions too, and replays auto-complete stale commands); transcript echo now also shows while `executing` and hides itself once the real bubble exists. Stuck five commands cancelled in prod during a short redeploy window; runtime reconnected and chain resumed clean |
| 26 | "OH AND NOW IT SHOWED EVEN OLD ONES" (second time) | fixed — the redeploy's retention prune (1125 rows) shifted the events window and exposed five stale `user.queued` rows from the jam: old-extension echo rows, permanent-looking "queued · waiting for pi" boxes for commands long finished. The transcript no longer renders user.queued rows at all (live queued state comes from the command itself, with cancel, via QueuedEcho); verified with a seeded stale row: absent after reload. Session generating them (my own) runs a pre-chain extension — it cannot restart itself; restarting it makes legacy emissions stop entirely |
| 27 | "resuming a session does not re-own?" | correct — and now fixed. pi --resume forks a NEW session file with a NEW id (the hub faithfully made a new row; the copied history only syncs if the resumed pi keeps running; theirs exited after 3s and left an empty ghost). Hub now adopts the predecessor on a chain session's first sync: same installation + cwd sharing entry ids ⇒ parent archived, child records continued_from; text match on the first prompt covers parents that predate chains. Empty registrations (hello, zero events, zero commands) are deleted when their runtime disconnects. Ghost row removed from prod; migration 003 |
| 14 | deploy: server BEFORE extension | DONE 2026-10-16 23:07 — archie(.254) image rebuilt + container recreated, healthz + migration + no-cache header verified; local extension copy refreshed; remaining: restart pi sessions, refresh extension on other machines |

## Deploy checklist (single server rebuild ships all of the above)

1. rebuild docker/server binary (embeds current web/dist) → redeploy .254
2. then refresh extension copy on machines (~/.pi/agent/extensions/pi-hub)
3. field-check: busy badge live, queued echo, mobile layout, no storm logs
| 28 | screen move created a second row for one conversation; bubble labels; generic "sending to pi" | screen move: reconnecting the same pi re-claims its row (native id unchanged); `/resume` forks a new file and the adoption link hands over. Icons: one stroke style for all — head (you), pi glyph (Pi), brain (thinking), wrench (tools), hourglass (every queued state); legacy user.queued rows still never render. Queue echoes now name the mode once pi holds the message: "follow-up queued in pi" / "steering pi" / "sent to pi · waiting for turn"; user.queued demoted to intermediate (live-only, `api:1` marker, optional command_id), server stamps `payload._mode` on commands (command_id or text join); steers/follow-ups typed in the pi console appear live as "typed in pi". Contract updated; verified rendered via seeded transcript |
| 29 | agent tool: wall of raw progress JSON (vox session) | fixed on three layers — extension drops tool.update ticks whose payload differs only in spinnerFrame/durationMs (kills ~90% at the source); server rewrites ONE tool.update row per (session, runtime, tool call) in place (migration 004 collapses the 20k existing rows and enforces it with a partial unique index; both live ingest paths patched, test added); web renders the state blob as a status line: `agent scout: Map motion event string literals - 14 tools, turn 8/8, 9.1k token, 1m27s, thinking…` with the final report as body, live updates latest-wins (transcript caps at one + events at 100). Verified rendered with the user's own blob |
