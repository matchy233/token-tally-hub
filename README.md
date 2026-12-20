# Token Tally Hub

Self-hosted multi-machine usage, cost, tool/MCP/skill/subagent activity, and plan quota history hub for coding agents (Claude Code, Codex, Cursor, OpenCode, Antigravity, Grok, Pi, Muse).

## Architecture

- **`packages/protocol`** — Pure Zod schemas and TypeScript contracts (reusing `paseo-token-tally/contracts`) for UTC hourly ingest, distributed leases, dashboard queries, and widget payloads.
- **`packages/hub-client`** — Shared typed HTTP client with Bearer auth, AbortSignal timeouts, error classification (`auth` / `rate_limited` / `timeout` / `network`), and Zod response validation.
- **`apps/hub`** — Node 24 HTTP server + `node:sqlite` storage (sharing one database with `paseo-token-tally/quota`'s `QuotaHistoryStore`), split ingest/read tokens, timezone-aware aggregation, multi-machine deduplication, periodic retention pruning, and static SPA/PWA hosting.
- **`apps/agent`** — Standalone multi-machine collector daemon (reusing `paseo-token-tally/core`), UTC hour-aligned snapshots with monotonic `seq`, non-overlapping scheduling, per-account quota lease coordination, and exponential backoff.
- **`apps/web`** — Installable PWA Web Dashboard (`/`) and embeddable frameless widget view (`/widget`) powered by Vite + `react-native-web` + `paseo-token-tally/ui`.

## Security & Network Policy

- **Loopback by default**: Hub binds `127.0.0.1:8787` by default. Binding a non-loopback address without **both** `HUB_INGEST_TOKEN` and `HUB_READ_TOKEN` refuses to start.
- **Split tokens**: `HUB_INGEST_TOKEN` grants write access (`/api/v1/ingest`, `/api/v1/lease`); `HUB_READ_TOKEN` grants read-only access (`/api/v1/dashboard`, `/api/v1/quota`, `/api/v1/widget`).
- **Collection behavior**:
  - By default, `apps/agent` only performs local read-only transcript scanning and passive Codex rollout rate-limit extraction—no provider account endpoints are called.
  - Cursor remote usage fetching requires explicit `--enable-cursor-remote`.
  - Active Claude or Codex CLI quota polling requires explicit `--poll-claude-quota` / `--poll-codex-quota` and coordinates per-account Hub leases with backoff on 401/403/429 responses.
  - Provider OAuth tokens are never uploaded to the Hub.

## Quick Start

```bash
pnpm install
pnpm build
pnpm test
```

### 1. Start the Hub (local loopback)

```bash
pnpm --filter @token-tally/hub start
# Dashboard PWA: http://127.0.0.1:8787/
# Widget view:   http://127.0.0.1:8787/widget?transparent=1
```

### 2. Run the Agent on each machine

```bash
pnpm --filter @token-tally/agent start -- \
  --hub-url http://127.0.0.1:8787 \
  --once
```

Remove `--once` to run as a continuous daemon (`--interval 120`).

### 3. Docker Compose (Production / Self-Hosted)

```bash
cp .env.example .env
# Edit .env and set distinct HUB_INGEST_TOKEN and HUB_READ_TOKEN
docker compose -f deploy/docker/docker-compose.yml up -d --build
```

Docker Compose binds `127.0.0.1:8787:8787` on the host by default; place behind Caddy/Nginx/Tailscale with HTTPS for remote access and PWA installation.
