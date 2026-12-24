import {
  DashboardPayloadSchema,
  HealthResponseSchema,
  IngestResponseSchema,
  LeaseResponseSchema,
  LimitsPayloadSchema,
  type LimitsPayload,
  MachinesPayloadSchema,
  QuotaHistoryOutput,
  UsageOverviewSchema,
  UsageSummary,
  WidgetPayloadSchema,
  type DashboardPayload,
  type DashboardQuery,
  type HealthResponse,
  type IngestPayload,
  type IngestResponse,
  type LeaseRequest,
  type LeaseResponse,
  type MachinesPayload,
  type MachineUsageQuery,
  type QuotaHistoryInput,
  type UsageOverview,
  type UsageOverviewQuery,
  type WidgetPayload,
  type WidgetQuery,
} from "@token-tally/protocol";
import type { z } from "zod";

export type HubErrorCode =
  | "auth"
  | "rate_limited"
  | "timeout"
  | "network"
  | "validation"
  | "http";

export class HubClientError extends Error {
  readonly code: HubErrorCode;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: {
      readonly code: HubErrorCode;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
      readonly cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "HubClientError";
    this.code = options.code;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface HubClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface HubClient {
  health(): Promise<HealthResponse>;
  ingest(payload: IngestPayload): Promise<IngestResponse>;
  acquireLease(req: LeaseRequest): Promise<LeaseResponse>;
  getDashboard(query?: Partial<DashboardQuery>): Promise<DashboardPayload>;
  getMachines(): Promise<MachinesPayload>;
  getLimits(): Promise<LimitsPayload>;
  getUsageSummary(query: MachineUsageQuery): Promise<UsageSummary>;
  getUsageOverview(query: UsageOverviewQuery): Promise<UsageOverview>;
  getQuotaHistory(query?: Partial<QuotaHistoryInput>): Promise<QuotaHistoryOutput>;
  getWidget(query?: Partial<WidgetQuery>): Promise<WidgetPayload>;
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function parseRetryAfter(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

function buildSearchParams(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

export function createHubClient(options: HubClientOptions): HubClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function request<T>(
    method: "GET" | "POST",
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (options.token) {
      headers["Authorization"] = `Bearer ${options.token}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new HubClientError(`Hub request timed out after ${timeoutMs}ms (${method} ${path})`, {
          code: "timeout",
          cause: error,
        });
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new HubClientError(`Hub request timed out after ${timeoutMs}ms (${method} ${path})`, {
          code: "timeout",
          cause: error,
        });
      }
      throw new HubClientError(
        `Hub network error (${method} ${path}): ${error instanceof Error ? error.message : String(error)}`,
        { code: "network", cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
      let detail = response.statusText;
      try {
        const text = await response.text();
        if (text) {
          try {
            const parsed = JSON.parse(text) as { error?: string; message?: string };
            detail = parsed.error ?? parsed.message ?? text.slice(0, 200);
          } catch {
            detail = text.slice(0, 200);
          }
        }
      } catch {
        // ignore body read error
      }

      if (response.status === 401 || response.status === 403) {
        throw new HubClientError(`Hub authentication failed (${response.status}): ${detail}`, {
          code: "auth",
          status: response.status,
        });
      }
      if (response.status === 429) {
        throw new HubClientError(`Hub rate limited (429): ${detail}`, {
          code: "rate_limited",
          status: 429,
          retryAfterSeconds,
        });
      }
      throw new HubClientError(`Hub HTTP error (${response.status}): ${detail}`, {
        code: "http",
        status: response.status,
        retryAfterSeconds,
      });
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      throw new HubClientError(`Hub returned invalid JSON (${method} ${path})`, {
        code: "validation",
        status: response.status,
        cause: error,
      });
    }

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new HubClientError(
        `Hub response schema mismatch (${method} ${path}): ${parsed.error.message}`,
        { code: "validation", status: response.status },
      );
    }
    return parsed.data;
  }

  return {
    health() {
      return request("GET", "/api/v1/health", HealthResponseSchema);
    },
    ingest(payload) {
      return request("POST", "/api/v1/ingest", IngestResponseSchema, payload);
    },
    acquireLease(req) {
      return request("POST", "/api/v1/lease", LeaseResponseSchema, req);
    },
    getDashboard(query = {}) {
      const qs = buildSearchParams({
        range: query.range,
        tz: query.tz,
        machineId: query.machineId,
        provider: query.provider,
        quotaDays: query.quotaDays,
      });
      return request("GET", `/api/v1/dashboard${qs}`, DashboardPayloadSchema);
    },
    getMachines() {
      return request("GET", "/api/v1/machines", MachinesPayloadSchema);
    },
    getLimits() {
      return request("GET", "/api/v1/limits", LimitsPayloadSchema);
    },
    getUsageSummary(query) {
      const qs = buildSearchParams({
        machineId: query.machineId,
        since: query.since,
        until: query.until,
        resolution: query.resolution,
        timeZone: query.timeZone,
        sessionPresence: query.sessionPresence ? "true" : undefined,
      });
      return request("GET", `/api/v1/usage-summary${qs}`, UsageSummary);
    },
    getUsageOverview(query) {
      const qs = buildSearchParams({
        machineId: query.machineId,
        since: query.since,
        until: query.until,
        resolution: query.resolution,
        timeZone: query.timeZone,
      });
      return request("GET", `/api/v1/usage-overview${qs}`, UsageOverviewSchema);
    },
    getQuotaHistory(query = {}) {
      const qs = buildSearchParams({
        days: query.days,
        bucketHours: query.bucketHours,
        bucketMinutes: query.bucketMinutes,
        provider: query.provider,
      });
      return request("GET", `/api/v1/quota${qs}`, QuotaHistoryOutput);
    },
    getWidget(query = {}) {
      const qs = buildSearchParams({
        tz: query.tz,
        quotaDays: query.quotaDays,
      });
      return request("GET", `/api/v1/widget${qs}`, WidgetPayloadSchema);
    },
  };
}
