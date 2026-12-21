#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { loadHubConfig, validateHubSecurity } from "./config.js";
import { createHubHttpServer } from "./http.js";
import { HubStore } from "./store.js";

function autoDetectWebDistDir(): string | null {
  const here = NodePath.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    NodePath.resolve(here, "../../web/dist"),
    NodePath.resolve(process.cwd(), "apps/web/dist"),
  ];
  for (const dir of candidates) {
    if (NodeFS.existsSync(NodePath.join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

async function main(): Promise<void> {
  const baseConfig = loadHubConfig(process.env, process.cwd());
  const config = {
    ...baseConfig,
    webDistDir: baseConfig.webDistDir ?? autoDetectWebDistDir(),
  };

  const { warnings } = validateHubSecurity(config);
  for (const warning of warnings) {
    console.warn(`[hub] WARNING: ${warning}`);
  }

  const store = new HubStore({
    dbPath: config.dbPath,
    retentionDays: config.retentionDays,
    machineOnlineWindowMs: config.machineOnlineWindowMs,
  });

  // Initial prune on startup, then periodic prune (P2-1).
  store.prune(Date.now());
  const pruneTimer = setInterval(() => {
    try {
      const result = store.prune(Date.now());
      if (result.usageDeleted > 0 || result.activityDeleted > 0) {
        console.log(
          `[hub] Pruned expired rows: usage=${result.usageDeleted}, activity=${result.activityDeleted}`,
        );
      }
    } catch (error) {
      console.error("[hub] Prune failed:", error);
    }
  }, config.pruneIntervalMs);
  pruneTimer.unref();

  const server = createHubHttpServer({ store, config });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const authState = (token: string | null) =>
    config.auth === "off" ? "off" : token ? "enabled" : "open-loopback";
  console.log(
    `[hub] Listening on http://${config.host}:${config.port} (db=${config.dbPath}, web=${config.webDistDir ?? "disabled"}, ingestAuth=${authState(config.ingestToken)}, readAuth=${authState(config.readToken)})`,
  );

  const shutdown = (signal: string) => {
    console.log(`[hub] Received ${signal}, shutting down…`);
    clearInterval(pruneTimer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("[hub] Fatal error:", error instanceof Error ? error.message : error);
  process.exit(1);
});
