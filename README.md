# Token Tally Hub

Self-hosted multi-machine usage, cost, tool/MCP/skill/subagent activity, and plan quota history hub for coding agents (Claude Code, Codex, Cursor, OpenCode, Antigravity, Grok, Pi, Muse, GitHub Copilot, OMP, Kilo Code).

## Architecture

- **`packages/protocol`** — Pure Zod schemas and TypeScript contracts (reusing `paseo-token-tally/contracts`) for UTC hourly ingest, distributed leases, dashboard queries, and widget payloads.
- **`packages/hub-client`** — Shared typed HTTP client with Bearer auth, AbortSignal timeouts, error classification (`auth` / `rate_limited` / `timeout` / `network`), and Zod response validation.
- **`apps/hub`** — Bun HTTP server + `node:sqlite` storage (sharing one database with `paseo-token-tally/quota`'s `QuotaHistoryStore`), split ingest/read tokens, timezone-aware aggregation, multi-machine deduplication, periodic retention pruning, and static SPA/PWA hosting.
- **`apps/agent`** — Standalone multi-machine collector daemon (reusing `paseo-token-tally/core`), UTC hour-aligned snapshots with monotonic `seq`, non-overlapping scheduling, per-account quota lease coordination, and exponential backoff.
- **`apps/web`** — Installable PWA Web Dashboard (`/`), an overview by harness and by the app each session was started from (`/overview`), and an embeddable frameless widget view (`/widget`) powered by Vite + `react-native-web` + `paseo-token-tally/ui`.
- **`apps/widget-win`** — Native Windows desktop widget plugin for **BeWidgets** (`.NET 8` / `WinUI 3` / `BeWidgets.Widget 1.7.5.24` / `WebView2`), packaged as `.wpkg` to stay pinned on the desktop layer (`Win+D` safe).
- **`apps/widget-macos`** — Native macOS 14+ **SwiftUI + `WidgetKit`** desktop widget extension + settings companion app for the native macOS Desktop Widget Gallery.

## Security & Network Policy

- **Loopback by default**: Hub binds `127.0.0.1:8787` by default. Binding a non-loopback address without **both** `HUB_INGEST_TOKEN` and `HUB_READ_TOKEN` refuses to start.
- **Split tokens**: `HUB_INGEST_TOKEN` grants write access (`/api/v1/ingest`, `/api/v1/lease`); `HUB_READ_TOKEN` grants read-only access (`/api/v1/dashboard`, `/api/v1/usage-overview`, `/api/v1/quota`, `/api/v1/widget`).
- **Trusted network**: when only a private network such as a tailnet can reach the Hub, set `HUB_AUTH=off` and leave both tokens unset; the Hub then serves and accepts data without tokens. Setting tokens together with `HUB_AUTH=off` is rejected at startup.
- **Collection behavior**:
  - By default, `apps/agent` only performs local read-only transcript scanning and passive Codex rollout rate-limit extraction—no provider account endpoints are called.
  - Cursor remote usage fetching requires explicit `--enable-cursor-remote`.
  - Active Claude or Codex CLI quota polling requires explicit `--poll-claude-quota` / `--poll-codex-quota` and coordinates per-account Hub leases with backoff on 401/403/429 responses.
  - Provider OAuth tokens are never uploaded to the Hub.

## Quick Start

The toolchain is [Bun](https://bun.com), pinned in `mise.toml`.

```bash
mise install
bun install
bun run build      # web dashboard
bun run typecheck
bun test
```

### 1. Start the Hub (local loopback)

```bash
bun run dev:hub
# Dashboard PWA: http://127.0.0.1:8787/
# Overview:      http://127.0.0.1:8787/overview
# Widget view:   http://127.0.0.1:8787/widget?transparent=1
```

### 2. Run the Agent on each machine

Download the binary for the machine from the [latest release](https://github.com/matchy233/token-tally-hub/releases/latest) (`token-tally-agent-<os>-<arch>`, checksums in `SHA256SUMS`), then:

```bash
token-tally-agent --hub-url https://hub.example.ts.net --token "$HUB_INGEST_TOKEN"
```

Add `--once` for a single collection cycle; without it the Agent keeps running (`--interval 120`). The same options can be set with `AGENT_HUB_URL`, `AGENT_INGEST_TOKEN`, and the other `AGENT_*` variables (`--help` lists them).

Each upload labels sessions with the app they were started from. Usage stored before that has no label; update the Hub, back up its database, then run the Agent once with `--once --relabel-days <days>` on each machine. Hours for which the local transcripts now hold less than the Hub are kept as they are.

From a checkout, `bun run dev:agent` runs it from source and `bun run compile:agent` builds the binary for the current machine.

### 3. Docker Compose (Production / Self-Hosted)

The Hub image is published as `ghcr.io/matchy233/token-tally-hub` (linux/amd64, linux/arm64).

```bash
cp .env.example .env
# Edit .env and set distinct HUB_INGEST_TOKEN and HUB_READ_TOKEN
docker compose --env-file .env -f deploy/docker/docker-compose.yml up -d
```

Docker Compose binds `127.0.0.1:8787:8787` on the host by default; place behind Caddy/Nginx/Tailscale with HTTPS for remote access and PWA installation. Add `--build` to build the image from the checkout instead of pulling it.

### 4. Native Desktop Widgets

- **Windows (BeWidgets `.wpkg`)**: see [`apps/widget-win/README.md`](apps/widget-win/README.md) (requires `.NET 8 SDK`, WinUI 3 unpackaged build, then BeWidgets Widget Packager).
- **macOS (`WidgetKit`)**: see [`apps/widget-macos/README.md`](apps/widget-macos/README.md) (requires macOS 14+ & Xcode 15+; `xcodegen generate`).

## License

The logo files (`assets/icon.png`, `apps/web/public/icons/*`) are licensed under CC BY-NC-ND 4.0 to the extent copyrightable; see [`assets/LICENSE-logo.md`](assets/LICENSE-logo.md). The source code is licensed under the [MIT License](LICENSE). The logo license grants no trademark rights.
