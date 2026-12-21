import * as NodePath from "node:path";

/** `off`: the network in front of the Hub (e.g. a tailnet) is the only access control. */
export type HubAuth = "tokens" | "off";

export interface HubConfig {
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  readonly auth: HubAuth;
  readonly ingestToken: string | null;
  readonly readToken: string | null;
  readonly corsOrigins: readonly string[];
  readonly retentionDays: number;
  readonly pruneIntervalMs: number;
  readonly maxBodyBytes: number;
  readonly webDistDir: string | null;
  readonly machineOnlineWindowMs: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Enforces P0-2 security policy: binding a non-loopback address without explicit
 * split ingest + read tokens fails fast at startup.
 */
export function validateHubSecurity(
  config: Pick<HubConfig, "host" | "auth" | "ingestToken" | "readToken">,
): {
  readonly warnings: string[];
} {
  const warnings: string[] = [];
  if (config.auth !== "off" && !isLoopbackHost(config.host)) {
    const missing: string[] = [];
    if (!config.ingestToken) missing.push("HUB_INGEST_TOKEN");
    if (!config.readToken) missing.push("HUB_READ_TOKEN");
    if (missing.length > 0) {
      throw new Error(
        `Refusing to bind non-loopback host "${config.host}" without required auth token(s): ${missing.join(", ")}. ` +
          `Bind 127.0.0.1 for local-only use or configure separate HUB_INGEST_TOKEN and HUB_READ_TOKEN.`,
      );
    }
  }
  if (config.ingestToken && config.readToken && config.ingestToken === config.readToken) {
    warnings.push(
      "HUB_INGEST_TOKEN and HUB_READ_TOKEN are identical; prefer distinct tokens so dashboards/widgets remain read-only.",
    );
  }
  return { warnings };
}

function parseIntEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function cleanToken(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function parseAuth(value: string | undefined): HubAuth {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "" || normalized === "tokens") return "tokens";
  if (normalized === "off") return "off";
  throw new Error(`HUB_AUTH must be "tokens" or "off", got "${value}".`);
}

export function loadHubConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): HubConfig {
  const host = (env["HUB_HOST"]?.trim() || "127.0.0.1");
  const port = parseIntEnv(env["HUB_PORT"], 8787, 1, 65535);
  const dataDir = env["HUB_DATA_DIR"]?.trim() || NodePath.join(cwd, "data");
  const dbPath = env["HUB_DB_PATH"]?.trim() || NodePath.join(dataDir, "hub.sqlite");
  const auth = parseAuth(env["HUB_AUTH"]);
  const ingestToken = cleanToken(env["HUB_INGEST_TOKEN"]);
  const readToken = cleanToken(env["HUB_READ_TOKEN"]);
  if (auth === "off" && (ingestToken || readToken)) {
    throw new Error("HUB_AUTH=off conflicts with HUB_INGEST_TOKEN/HUB_READ_TOKEN; remove the tokens or the setting.");
  }
  const corsOrigins = (env["HUB_CORS_ORIGINS"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "*");
  const retentionDays = parseIntEnv(env["HUB_RETENTION_DAYS"], 180, 7, 3650);
  const pruneHours = parseIntEnv(env["HUB_PRUNE_INTERVAL_HOURS"], 6, 1, 168);
  const maxBodyBytes = parseIntEnv(env["HUB_MAX_BODY_BYTES"], 10 * 1024 * 1024, 65536, 100 * 1024 * 1024);
  const webDistDir = env["HUB_WEB_DIST_DIR"]?.trim() || null;
  const machineOnlineMinutes = parseIntEnv(env["HUB_MACHINE_ONLINE_MINUTES"], 15, 1, 1440);

  return {
    host,
    port,
    dbPath,
    auth,
    ingestToken,
    readToken,
    corsOrigins,
    retentionDays,
    pruneIntervalMs: pruneHours * 60 * 60 * 1000,
    maxBodyBytes,
    webDistDir,
    machineOnlineWindowMs: machineOnlineMinutes * 60 * 1000,
  };
}
