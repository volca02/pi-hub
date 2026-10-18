# Pi Hub

Self-hosted control plane for multiple [Pi](https://pi.dev/) coding-agent
processes. Users log in, issue installation tokens, Pi processes connect
through an outbound WebSocket extension, and users inspect live/historical
sessions and queue prompts remotely.

Pi stays the source of truth for execution. The Hub is a synchronized
observer and authorized remote controller. The extension never blocks Pi
on network or Hub activity — see `docs/pi-hub-spec.md` §5.

## Layout

| Path | What |
|---|---|
| `server/` | Rust (axum + sqlx/SQLite) — API, WebSocket, queue, embedded web assets |
| `web/` | React + Vite + Tailwind single-page app, built into `web/dist`, embedded in the server |
| `extension/` | Pi extension (TypeScript, loaded by pi via jiti) |
| `installer/` | `install.sh` — extension enrollment script |
| `docs/` | Product spec + internal wire/HTTP contract |

## Quick start (bare)

```sh
# build web assets, then the server (embeds them)
cd web && npm install && npm run build && cd ..
cd server && cargo run --release
# http://127.0.0.1:8080 — first visit: POST /api/v1/init creates the admin user
```

Open the app, create the admin account, then create an installation token
on the Tokens page. The page shows the token once and the install recipe.

On a machine running Pi:

```sh
curl -fsSLo /tmp/pi-hub-install.sh http://<hub>/api/v1/install.sh
sh /tmp/pi-hub-install.sh --endpoint http://<hub>   # reads token from stdin
# plaintext http to a LAN host additionally needs --insecure
# or manually: /hub-setup inside pi, then /hub-doctor
```

Restart pi. The footer shows `Hub: synced` when connected.

## Container (podman/docker)

```sh
podman build -t localhost/pi-hub:0.1.0 .
podman-compose up -d          # or: podman run -d -v pi-hub-data:/data -p 127.0.0.1:8080:8080 localhost/pi-hub:0.1.0
```

TLS is expected at a reverse proxy; `PI_HUB_COOKIE_SECURE=true` and
`PI_HUB_TRUST_PROXY=true` when behind one. Only the loopback port is
published by default.

## Configuration (server env)

| Var | Default | Meaning |
|---|---|---|
| `PI_HUB_BIND` | `127.0.0.1:8080` | listen address |
| `PI_HUB_DATABASE_URL` | `sqlite://data/pi-hub.db?mode=rwc` | SQLite URL |
| `PI_HUB_PUBLIC_URL` | — | canonical external URL (install recipes) |
| `PI_HUB_COOKIE_SECURE` | `false` | set true behind TLS proxy |
| `PI_HUB_TRUST_PROXY` | `false` | honor `X-Forwarded-*` |
| `PI_HUB_MAX_EVENT_BYTES` | `65536` | per-event payload cap |
| `PI_HUB_INSTALL_SCRIPT` | `installer/install.sh` | path served at `/api/v1/install.sh` |
| `PI_HUB_BACKUP_DIR` | `backups/` beside the db | online `VACUUM INTO` snapshot directory |
| `PI_HUB_BACKUP_INTERVAL_SECS` | `21600` (6h) | snapshot cadence; `0` disables |
| `PI_HUB_BACKUP_KEEP` | `28` | snapshots kept (28 x 6h = 7 days) |
| `PI_HUB_ARCHIVE_AFTER_DAYS` | `0` (off) | auto-hide sessions idle this long; archives stay recoverable from the sidebar |

## Operations

- Health: `GET /healthz` (process), `GET /readyz` (DB).
- Backups: every interval the server writes one self-consistent file under
  `PI_HUB_BACKUP_DIR` (`VACUUM INTO`, WAL-safe while writing). Restore = stop
  the server, copy the newest snapshot onto the db path, start. No WAL
  sidecar races, no exec-into-the-container.
- Logs: structured JSON on stdout; tokens and prompt content are never logged.
- Token revocation immediately disconnects the installation's agent sockets.
- Queue: prompts are durable server-side FIFO per session and only execute
  against the matching active session in a live runtime.

## Development

```sh
cd server && cargo test        # unit + e2e (spawns server on ephemeral port)
cd web && npm run dev          # vite dev server, proxy /api to :8080 (see vite.config.ts)
cd extension && npx tsc --noEmit && bun test
```

Loading the extension from source for development:

```sh
pi --extension extension/src/index.ts
```

## Security notes

- Hub access = ability to direct a local agent that runs real tools.
  Treat accounts and tokens as high-impact credentials.
- Tokens: 256-bit, shown once, stored only as SHA-256 verifiers.
- Passwords: Argon2id. Cookies: HttpOnly + SameSite, CSRF double-submit.
- The extension stores the token in `~/.pi/agent/pi-hub/credentials.json`
  (mode 0600). Revocation is done in the web UI and also blocks reconnect.
