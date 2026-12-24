import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import {
  DashboardQuerySchema,
  IngestPayloadSchema,
  isValidTimeZone,
  LeaseRequestSchema,
  MachineUsageQuerySchema,
  UsageOverviewQuerySchema,
  QuotaHistoryInput,
  WidgetQuerySchema,
} from "@token-tally/protocol";
import type { HubConfig } from "./config.js";
import type { HubStore } from "./store.js";
import packageJson from "../package.json" with { type: "json" };

const HUB_VERSION = packageJson.version;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return NodeCrypto.timingSafeEqual(a, b);
}

function extractBearerToken(req: NodeHttp.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function sendJson(
  res: NodeHttp.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: NodeHttp.IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error(`Request body exceeds limit of ${maxBytes} bytes`), {
        statusCode: 413,
      });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) {
    throw Object.assign(new Error("Empty request body"), { statusCode: 400 });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function applyCors(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  allowedOrigins: readonly string[],
): boolean {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== "string") return true;
  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
    return true;
  }
  return false;
}

function serveStaticFile(
  webDistDir: string,
  pathname: string,
  res: NodeHttp.ServerResponse,
): boolean {
  const resolvedRoot = NodePath.resolve(webDistDir);
  const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let candidate = NodePath.resolve(resolvedRoot, relPath);

  // Prevent path traversal outside webDistDir.
  if (!candidate.startsWith(resolvedRoot + NodePath.sep) && candidate !== resolvedRoot) {
    return false;
  }

  let filePath = candidate;
  if (!NodeFS.existsSync(filePath) || NodeFS.statSync(filePath).isDirectory()) {
    // SPA fallback for client routes such as /widget
    filePath = NodePath.join(resolvedRoot, "index.html");
    if (!NodeFS.existsSync(filePath)) return false;
  }

  const ext = NodePath.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const isImmutableAsset = pathname.startsWith("/assets/");
  const cacheControl =
    ext === ".html" || pathname === "/sw.js" || pathname === "/manifest.webmanifest"
      ? "no-cache"
      : isImmutableAsset
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600";

  const content = NodeFS.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(content);
  return true;
}

export interface CreateHubServerOptions {
  readonly store: HubStore;
  readonly config: HubConfig;
  readonly now?: () => number;
}

export function createHubHttpServer(options: CreateHubServerOptions): NodeHttp.Server {
  const { store, config } = options;
  const now = options.now ?? (() => Date.now());
  const startedAtMs = now();

  return NodeHttp.createServer(async (req, res) => {
    try {
      const originAllowed = applyCors(req, res, config.corsOrigins);
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const pathname = url.pathname;

      if (method === "OPTIONS") {
        if (!originAllowed) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === "/api/v1/health" && method === "GET") {
        const nowMs = now();
        sendJson(res, 200, {
          status: "ok",
          version: HUB_VERSION,
          uptimeSeconds: Math.max(0, Math.round((nowMs - startedAtMs) / 1000)),
          machinesCount: store.countMachines(),
          now: new Date(nowMs).toISOString(),
        });
        return;
      }

      if (pathname === "/api/v1/ingest" && method === "POST") {
        if (config.ingestToken) {
          const token = extractBearerToken(req);
          if (!token || !safeTokenEqual(token, config.ingestToken)) {
            sendJson(res, 401, { error: "Unauthorized: valid ingest Bearer token required." });
            return;
          }
        }
        const raw = await readJsonBody(req, config.maxBodyBytes);
        const parsed = IngestPayloadSchema.safeParse(raw);
        if (!parsed.success) {
          sendJson(res, 400, {
            error: "Invalid ingest payload",
            issues: parsed.error.issues,
          });
          return;
        }
        const result = store.ingest(parsed.data, now());
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/v1/lease" && method === "POST") {
        if (config.ingestToken) {
          const token = extractBearerToken(req);
          if (!token || !safeTokenEqual(token, config.ingestToken)) {
            sendJson(res, 401, { error: "Unauthorized: valid ingest Bearer token required." });
            return;
          }
        }
        const raw = await readJsonBody(req, 65536);
        const parsed = LeaseRequestSchema.safeParse(raw);
        if (!parsed.success) {
          sendJson(res, 400, {
            error: "Invalid lease request",
            issues: parsed.error.issues,
          });
          return;
        }
        const result = store.acquireLease(parsed.data, now());
        sendJson(res, 200, result);
        return;
      }

      const isReadRoute =
        method === "GET" &&
        (pathname === "/api/v1/dashboard" ||
          pathname === "/api/v1/machines" ||
          pathname === "/api/v1/limits" ||
          pathname === "/api/v1/usage-summary" ||
          pathname === "/api/v1/usage-overview" ||
          pathname === "/api/v1/quota" ||
          pathname === "/api/v1/widget");

      if (isReadRoute) {
        if (config.readToken) {
          const token = extractBearerToken(req);
          if (!token || !safeTokenEqual(token, config.readToken)) {
            sendJson(res, 401, { error: "Unauthorized: valid read Bearer token required." });
            return;
          }
        }

        const params = Object.fromEntries(url.searchParams.entries());

        if (pathname === "/api/v1/dashboard") {
          const parsed = DashboardQuerySchema.safeParse(params);
          if (!parsed.success) {
            sendJson(res, 400, { error: "Invalid dashboard query", issues: parsed.error.issues });
            return;
          }
          if (!isValidTimeZone(parsed.data.tz)) {
            sendJson(res, 400, { error: `Invalid IANA time zone: ${parsed.data.tz}` });
            return;
          }
          const payload = store.queryDashboard(parsed.data, now());
          sendJson(res, 200, payload);
          return;
        }

        if (pathname === "/api/v1/machines") {
          sendJson(res, 200, { machines: store.listMachines(now()), retentionDays: store.retentionDays });
          return;
        }

        if (pathname === "/api/v1/limits") {
          sendJson(res, 200, store.queryLimits(now()));
          return;
        }

        if (pathname === "/api/v1/usage-summary") {
          const parsed = MachineUsageQuerySchema.safeParse(params);
          if (!parsed.success) {
            sendJson(res, 400, { error: "Invalid usage summary query", issues: parsed.error.issues });
            return;
          }
          if (!isValidTimeZone(parsed.data.timeZone)) {
            sendJson(res, 400, { error: `Invalid IANA time zone: ${parsed.data.timeZone}` });
            return;
          }
          const summary = store.queryMachineUsage(parsed.data, now());
          if (!summary) {
            sendJson(res, 404, { error: `Unknown machine: ${parsed.data.machineId}` });
            return;
          }
          sendJson(res, 200, summary);
          return;
        }

        if (pathname === "/api/v1/usage-overview") {
          const parsed = UsageOverviewQuerySchema.safeParse(params);
          if (!parsed.success) {
            sendJson(res, 400, { error: "Invalid usage overview query", issues: parsed.error.issues });
            return;
          }
          if (!isValidTimeZone(parsed.data.timeZone)) {
            sendJson(res, 400, { error: `Invalid IANA time zone: ${parsed.data.timeZone}` });
            return;
          }
          sendJson(res, 200, store.queryUsageOverview(parsed.data, now()));
          return;
        }

        if (pathname === "/api/v1/quota") {
          const parsed = QuotaHistoryInput.safeParse({
            days: params["days"] ? Number(params["days"]) : undefined,
            bucketHours: params["bucketHours"] ? Number(params["bucketHours"]) : undefined,
            bucketMinutes: params["bucketMinutes"] ? Number(params["bucketMinutes"]) : undefined,
            provider: params["provider"] || undefined,
          });
          if (!parsed.success) {
            sendJson(res, 400, { error: "Invalid quota query", issues: parsed.error.issues });
            return;
          }
          const payload = store.queryQuotaHistory(parsed.data, now());
          sendJson(res, 200, payload);
          return;
        }

        if (pathname === "/api/v1/widget") {
          const parsed = WidgetQuerySchema.safeParse(params);
          if (!parsed.success) {
            sendJson(res, 400, { error: "Invalid widget query", issues: parsed.error.issues });
            return;
          }
          if (!isValidTimeZone(parsed.data.tz)) {
            sendJson(res, 400, { error: `Invalid IANA time zone: ${parsed.data.tz}` });
            return;
          }
          const payload = store.queryWidget(parsed.data, now());
          sendJson(res, 200, payload);
          return;
        }
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
        return;
      }

      if (method === "GET" && config.webDistDir && serveStaticFile(config.webDistDir, pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      const statusCode =
        typeof error === "object" && error !== null && "statusCode" in error
          ? Number((error as { statusCode: unknown }).statusCode)
          : 500;
      const message = error instanceof Error ? error.message : "Internal server error";
      if (!res.headersSent) {
        sendJson(res, statusCode, { error: message });
      }
    }
  });
}
