# Testing Pi Hub

All tests run bare (no containers). The container is only used for deployment
(build it with podman on the deploy machine).

## Automated

```sh
cd server && cargo test          # 20 unit + 2 e2e + 3 acl tests (spawns real server + WS clients)
cd extension && bun test         # 43 tests: outbox, status machine, connection (fake WS), dispatch, lifecycle
cd extension && npx tsc --noEmit # strict types
cd web && npm run build          # tsc + vite
```

## Interop (real extension code ↔ real server)

Terminal 1:
```sh
cd server && PI_HUB_DATABASE_URL=sqlite:///tmp/hub.db?mode=rwc cargo run
```
Terminal 2 (after creating the admin via the web UI or `/api/v1/init`):
```sh
ADMIN_USER=admin ADMIN_PASS=... node scripts/interop-check.mjs
```
It drives the real extension `Lifecycle`/`ConnectionWorker` against the server:
handshake, durable event ack, remote prompt to `pi.sendUserMessage`,
command completion (status path, with tagged `message.end` fallback),
clean idempotent shutdown.

## Smoke without pi

```sh
node scripts/mock-agent.mjs <installation-token>   # fake Pi over the agent WS
```
Then in the browser: queue a prompt, watch the transcript and queue panel.

## Real Pi

```sh
pi --extension extension/src/index.ts
# footer: Hub: setup (unconfigured) → run /hub-setup, /hub-doctor [--probe]
```

## Spec §16 coverage

| Acceptance area | Covered by |
|---|---|
| Two users cannot see/control each other's sessions | `server/tests/acl.rs` |
| Admin cannot read conversations | `server/tests/acl.rs` |
| Token + install + machine online | e2e + interop + smoke |
| Prompt queued offline, executed when matching session returns | `acl.rs` |
| Command idempotency, cancel, reorder, one-in-flight | server unit tests, e2e |
| Durable ack cursor, gaps, snapshot reconciliation | server unit (cursor) + e2e |
| Outbox bounds, coalescing, canonical-never-dropped | extension tests |
| Reconnect/resume from seq, replay, 4401 stop, obsolete-gen no-ops | extension tests |
| Real code over real WS (handshake/ack/prompt/complete/shutdown) | `scripts/interop-check.mjs` |
| Footer states | extension status tests + smoke |

Not yet covered (design done, harness missing): browser-refresh queue
survival in the UI itself (server-side state is covered), interrupt
out-of-band delivery against a busy runtime, heartbeat-expiry presence
flipping to offline, login rate limiting, and concurrent-stream
backpressure benchmarks. Manual checklist for those:
`docs/pi-hub-spec.md` §16 remains the reference.

## Regression discipline (how "progressively better" gets measured)

Every incident gets a number in `docs/feedback-ledger.md`. Protocol/data
lessons must then get a test that cites the number - `bugNN_*` test names or
a `// regression: bugNN - …` line above the test. `scripts/ledger-coverage.mjs`
reads the ledger, greps the suites for citations, and reports:

- test counts per suite (server / extension / web)
- coverage: how many numbered lessons have a named regression test
- regressions: a suite shrinking below the blessed floor, or coverage
  dropping, exit non-zero

Run it after working on anything, and `--bless` when the numbers legitimately
grew (commit the new `scripts/.test-baseline.json`). It deliberately does not
demand 100%: UX/visual lessons (a palette, a pill, a button label) are not
unit-test material, and a fake-green metric is worse than an honest low one.
The bar is: **the same class of bug never arrives twice without a test
waiting for it.**

Suites and commands: `cd server && cargo test` (lib + acl + e2e + sync_v3 +
federation when it lands), `cd extension && bun test && npx tsc --noEmit`
(**both** - bun strips types without checking them; typecheck found two real
errors that tests could not see), `cd web && bun test test/ && npm run build`
(web typecheck is inside the build).
