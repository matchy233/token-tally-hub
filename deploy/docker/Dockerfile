# The Hub runtime has no native addons (SQLite is node:sqlite), so the build runs once on the
# build host and only the runtime stage is per target platform.
FROM --platform=$BUILDPLATFORM node:24-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@12.30.1 --activate

WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/hub-client/package.json packages/hub-client/
COPY apps/hub/package.json apps/hub/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY apps/hub ./apps/hub
COPY apps/web ./apps/web

RUN pnpm --filter @token-tally/protocol build \
  && pnpm --filter @token-tally/hub-client build \
  && pnpm --filter @token-tally/hub build \
  && pnpm --filter @token-tally/web build

FROM node:24-slim AS runtime

ENV NODE_ENV=production
ENV HUB_HOST=0.0.0.0
ENV HUB_PORT=8787
ENV HUB_DATA_DIR=/data
ENV HUB_WEB_DIST_DIR=/app/apps/web/dist

WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=builder /app/apps/hub/package.json ./apps/hub/
COPY --from=builder /app/apps/hub/dist ./apps/hub/dist
COPY --from=builder /app/apps/hub/node_modules ./apps/hub/node_modules
COPY --from=builder /app/apps/web/dist ./apps/web/dist

VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "apps/hub/dist/cli.js"]
