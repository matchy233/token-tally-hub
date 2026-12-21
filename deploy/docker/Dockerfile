# The Hub has no native addons (SQLite is node:sqlite), so it is cross-compiled once on the build
# host into a single executable per target platform.
# Bun version: keep in sync with mise.toml.
FROM --platform=$BUILDPLATFORM oven/bun:1.5.0-slim AS builder
ARG TARGETARCH

WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/hub-client/package.json packages/hub-client/
COPY apps/hub/package.json apps/hub/
COPY apps/agent/package.json apps/agent/
COPY apps/web/package.json apps/web/

RUN bun install --frozen-lockfile

COPY packages ./packages
COPY apps/hub ./apps/hub
COPY apps/web ./apps/web

RUN bun run --filter @token-tally/web build
RUN case "$TARGETARCH" in \
      amd64) target=bun-linux-x64-baseline ;; \
      arm64) target=bun-linux-arm64 ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
  && bun build --compile --minify --target="$target" apps/hub/src/cli.ts --outfile /out/token-tally-hub

FROM debian:trixie-slim AS runtime

ENV HUB_HOST=0.0.0.0
ENV HUB_PORT=8787
ENV HUB_DATA_DIR=/data
ENV HUB_WEB_DIST_DIR=/app/web

COPY --from=builder /out/token-tally-hub /usr/local/bin/token-tally-hub
COPY --from=builder /app/apps/web/dist /app/web

VOLUME ["/data"]
EXPOSE 8787

CMD ["token-tally-hub"]
