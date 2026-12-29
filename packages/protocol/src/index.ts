import { z } from "zod";
import {
  ActivityBucket,
  ActivityKind,
  CategoryCost,
  PricingInfo,
  ProviderSource,
  QuotaBarPoint,
  QuotaHistoryInput,
  QuotaHistoryOutput,
  QuotaProvider,
  QuotaResetEvent,
  QuotaResetReason,
  QuotaSnapshotInput,
  QuotaSnapshotSource,
  QuotaWindowSeries,
  TokenTotals,
  UsageAgent,
  UsageBucket,
  UsageProject,
  UsageProvider,
  UsageResolution,
  UsageSummary,
  UsageSummaryInput,
} from "paseo-token-tally/contracts";

export {
  ActivityBucket,
  ActivityKind,
  CategoryCost,
  PricingInfo,
  ProviderSource,
  QuotaBarPoint,
  QuotaHistoryInput,
  QuotaHistoryOutput,
  QuotaProvider,
  QuotaResetEvent,
  QuotaResetReason,
  QuotaSnapshotInput,
  QuotaSnapshotSource,
  QuotaWindowSeries,
  TokenTotals,
  UsageAgent,
  UsageBucket,
  UsageProject,
  UsageProvider,
  UsageResolution,
  UsageSummary,
  UsageSummaryInput,
};
export type UsageProject = z.infer<typeof UsageProject>;
export type UsageAgent = z.infer<typeof UsageAgent>;

/** UTC hourly bucket key, e.g. `2026-12-19T14`. */
export const UtcHourBucket = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}$/, "Expected UTC hour bucket YYYY-MM-DDTHH");
export type UtcHourBucket = z.infer<typeof UtcHourBucket>;

/** Safe opaque identifier (no raw filesystem paths or control chars). */
export const OpaqueAccountKey = z
  .string()
  .min(1)
  .max(128)
  .refine((v) => !/[\\/]/.test(v) && !v.includes(".."), {
    message: "accountKey must not contain raw filesystem path separators",
  });

export const MachineIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:-]+$/, "Invalid machineId format");

export const IngestCoverageSchema = z
  .object({
    /** Inclusive UTC ISO instant aligned to an hour boundary. */
    sinceUtc: z.string().datetime({ offset: true }),
    /** Exclusive UTC ISO instant aligned to an hour boundary. */
    untilUtc: z.string().datetime({ offset: true }),
    /** True when the agent scanned the full [sinceUtc, untilUtc) range for all listed providers. */
    complete: z.boolean(),
    /**
     * With `complete: false`: also replace an hour that has data, when the upload holds at least as
     * much of everything stored in it. Older Hubs ignore this and keep the hour.
     */
    relabel: z.boolean().optional(),
  })
  .refine((c) => Date.parse(c.untilUtc) > Date.parse(c.sinceUtc), {
    message: "coverage.untilUtc must be strictly after coverage.sinceUtc",
  });
export type IngestCoverage = z.infer<typeof IngestCoverageSchema>;

export const MachineSourceMetadataSchema = z.object({
  provider: UsageProvider,
  /** Stable identifier for the concrete local/remote source on this machine. */
  sourceId: z.string().min(1).max(128),
  /** Shared transcript-store hash when multiple machines mount the same directory. */
  storeId: z.string().min(1).max(128).optional(),
  /** Provider account identifier for account-level dedupe (e.g. Cursor). */
  accountId: OpaqueAccountKey.optional(),
  status: z.enum(["ok", "missing", "failed"]),
  sessions: z.number().int().nonnegative(),
  scannedFiles: z.number().int().nonnegative(),
  message: z.string().nullable().optional(),
});
export type MachineSourceMetadata = z.infer<typeof MachineSourceMetadataSchema>;

const UNREADABLE_PATHS_RE = /path\(s\) could not be read/i;

// Sync: paseo-token-tally/server/usage/tally.ts:141-162 reports status="ok" with an
// unreadable-paths message when some transcript paths failed to read while others succeeded.
export function hasIncompleteSource(
  source: Pick<MachineSourceMetadata, "status" | "message">,
): boolean {
  if (source.status === "failed") return true;
  return typeof source.message === "string" && UNREADABLE_PATHS_RE.test(source.message);
}

export const CreditRedemptionInputSchema = z.object({
  provider: UsageProvider,
  accountKey: OpaqueAccountKey,
  atMs: z.number().int().nonnegative(),
});
export type CreditRedemptionInput = z.infer<typeof CreditRedemptionInputSchema>;

export const UtcUsageBucketSchema = UsageBucket.extend({
  bucket: UtcHourBucket,
});
export type UtcUsageBucket = z.infer<typeof UtcUsageBucketSchema>;

export const UtcActivityBucketSchema = ActivityBucket.extend({
  bucket: UtcHourBucket,
});
export type UtcActivityBucket = z.infer<typeof UtcActivityBucketSchema>;

const SessionInHours = z.object({
  provider: UsageProvider,
  session: z.string().min(1).max(64),
  hours: z.array(UtcHourBucket).min(1),
  /** Null when the session counts toward its provider only, as in the plugin. */
  attribution: z
    .object({
      project: z.string().max(512).nullable(),
      agent: z.string().max(128).nullable(),
      inherited: z.boolean(),
    })
    .nullable(),
});

/** One session's UTC hours with counted records; `session` is a hash, never the raw id. */
export const SessionHoursSchema = SessionInHours
  .extend({
    /** Tokens counted in each of `hours`, in the same order. */
    tokens: z.array(z.number().int().nonnegative()).optional(),
    /** Epoch ms of the earliest record in each of `hours`, in the same order. */
    firstAtMs: z.array(z.number().int().nonnegative()).optional(),
  })
  .refine(
    ({ hours, tokens = hours, firstAtMs = hours }) => tokens.length === hours.length && firstAtMs.length === hours.length,
    "tokens and firstAtMs must have one entry per hour",
  );
export type SessionHours = z.infer<typeof SessionHoursSchema>;
/** The Usage screen's view of `SessionHours`, at the summary's resolution. */
export type SessionPresence = NonNullable<UsageSummary["sessionPresence"]>[number] &
  Pick<SessionHours, "tokens" | "firstAtMs">;

/** One session's tool calls per UTC hour; a session here need not have counted usage. */
export const ToolHoursSchema = SessionInHours
  .extend({
    calls: z.array(z.number().int().nonnegative()),
    /** Result size of each hour's calls, as the plugin counts it. */
    results: z.array(z.number().int().nonnegative()),
    firstAtMs: z.array(z.number().int().nonnegative()),
  })
  .refine(
    ({ hours, calls, results, firstAtMs }) => [calls, results, firstAtMs].every((values) => values.length === hours.length),
    "calls, results and firstAtMs must have one entry per hour",
  );
export type ToolHours = z.infer<typeof ToolHoursSchema>;
/** The Usage screen's view of `ToolHours`, at the summary's resolution. */
export type ToolPresence = Omit<ToolHours, "session" | "hours"> & Pick<SessionPresence, "sessionId" | "buckets">;
export type SessionSummary = UsageSummary & { readonly toolPresence?: ToolPresence[] | undefined };

/** A Paseo agent's name and place; its session counts come from `sessionHours`. */
export const UploadedAgentSchema = UsageAgent.omit({ sessions: true, childSessions: true });
export type UploadedAgent = z.infer<typeof UploadedAgentSchema>;

/** The app a session was started from; its harness is the `provider`. */
export const UsageSource = z.enum(["paseo", "t3-code", "cli", "desktop", "unidentified"]);
export type UsageSource = z.infer<typeof UsageSource>;
export type LabelledSource = Exclude<UsageSource, "unidentified">;

const SOURCE_AGENT_PREFIX = "source:";

/** Stands in the agent field for a session no known Paseo agent owns. */
export function sourceAgentId(source: LabelledSource): string {
  return `${SOURCE_AGENT_PREFIX}${source}`;
}

export function isSourceAgent(agent: string): boolean {
  return agent.startsWith(SOURCE_AGENT_PREFIX);
}

export function sourceOfAgent(agent: string | null | undefined): UsageSource {
  if (!agent) return "unidentified";
  if (!isSourceAgent(agent)) return "paseo";
  return UsageSource.safeParse(agent.slice(SOURCE_AGENT_PREFIX.length)).data ?? "unidentified";
}

const LooseRecord = z.record(z.string(), z.unknown());

/** One account's limits as the machine's Paseo reports them (`paseo usage`). */
export const LimitsReadingSchema = z.object({
  id: z.string().min(1).max(256),
  providerId: z.string().min(1).max(64),
  displayName: z.string().max(256),
  status: z.string().min(1).max(32),
  planLabel: z.string().max(128).nullable(),
  sourceLabel: z.string().max(128).nullable(),
  fetchedAt: z.string().datetime({ offset: true }).nullable(),
  windows: z.array(LooseRecord).max(64),
  balances: z.array(LooseRecord).max(64),
  details: z.array(LooseRecord).max(64),
  error: z.string().max(2000).nullable(),
});
export type LimitsReading = z.infer<typeof LimitsReadingSchema>;

export const LimitsPayloadSchema = z.object({
  providers: z.array(LimitsReadingSchema),
  now: z.string().datetime({ offset: true }),
});
export type LimitsPayload = z.infer<typeof LimitsPayloadSchema>;

export const IngestPayloadSchema = z.object({
  schemaVersion: z.literal(1),
  machineId: MachineIdSchema,
  machineName: z.string().min(1).max(128),
  platform: z.string().min(1).max(32).optional(),
  agentVersion: z.string().min(1).max(32).optional(),
  /** Monotonically increasing sequence number per machineId to reject stale out-of-order snapshots. */
  seq: z.number().int().positive(),
  sentAt: z.string().datetime({ offset: true }),
  reportedTimeZone: z.string().min(1).max(64),
  coverage: IngestCoverageSchema,
  /** Providers included in this snapshot (replaced atomically for [sinceUtc, untilUtc)). */
  providers: z.array(UsageProvider).min(1),
  usageBuckets: z.array(UtcUsageBucketSchema),
  activityBuckets: z.array(UtcActivityBucketSchema).default([]),
  projects: z.record(z.string(), UsageProject).optional(),
  /** Absent from older agents; then session counts come from `sources` and `projects`. */
  sessionHours: z.array(SessionHoursSchema).optional(),
  /** Absent when the agent's plugin does not name the sessions behind tool calls. */
  toolHours: z.array(ToolHoursSchema).optional(),
  agents: z.record(z.string(), UploadedAgentSchema).optional(),
  /** Absent when the agent could not read limits; the Hub keeps the last reading. */
  limits: z.array(LimitsReadingSchema).max(256).optional(),
  sources: z.array(MachineSourceMetadataSchema).default([]),
  quotaSnapshots: z.array(QuotaSnapshotInput).default([]),
  creditRedemptions: z.array(CreditRedemptionInputSchema).default([]),
});
export type IngestPayload = z.infer<typeof IngestPayloadSchema>;

export const HUB_SCHEMA_VERSION = 2;

export const IngestResponseSchema = z.object({
  accepted: z.boolean(),
  stale: z.boolean().default(false),
  machineId: z.string(),
  seq: z.number().int().nonnegative(),
  /** Highest seq the Hub holds for this machine; absent from older Hubs. */
  lastSeq: z.number().int().nonnegative().optional(),
  usageBucketsReplaced: z.number().int().nonnegative(),
  activityBucketsReplaced: z.number().int().nonnegative(),
  quotaSnapshotsRecorded: z.number().int().nonnegative(),
  resetsDetected: z.number().int().nonnegative(),
  /** Hours a `relabel` upload would have lowered, so the Hub kept them; absent from older Hubs. */
  hoursKept: z.number().int().nonnegative().optional(),
  hubSchemaVersion: z.number().int().positive().optional(),
  serverTime: z.string().datetime({ offset: true }),
});
export type IngestResponse = z.infer<typeof IngestResponseSchema>;

export const LeaseRequestSchema = z.object({
  provider: UsageProvider,
  accountKey: OpaqueAccountKey,
  machineId: MachineIdSchema,
  ttlSeconds: z.number().int().min(30).max(3600).default(300),
});
export type LeaseRequest = z.input<typeof LeaseRequestSchema>;
export type ParsedLeaseRequest = z.infer<typeof LeaseRequestSchema>;

export const LeaseResponseSchema = z.object({
  granted: z.boolean(),
  holderMachineId: z.string(),
  expiresAtMs: z.number().int().nonnegative(),
  retryAfterSeconds: z.number().int().nonnegative(),
});
export type LeaseResponse = z.infer<typeof LeaseResponseSchema>;

export const DashboardRangeSchema = z.enum(["24h", "7d", "30d", "90d", "all"]);
export type DashboardRange = z.infer<typeof DashboardRangeSchema>;

export const DashboardQuerySchema = z.object({
  range: DashboardRangeSchema.default("7d"),
  tz: z.string().min(1).max(64).default("UTC"),
  machineId: MachineIdSchema.optional(),
  provider: UsageProvider.optional(),
  quotaDays: z.coerce.number().int().min(1).max(90).default(30),
});
export interface DashboardQuery {
  readonly range?: DashboardRange;
  readonly tz?: string;
  readonly machineId?: string;
  readonly provider?: UsageProvider;
  readonly quotaDays?: number;
}
export type ParsedDashboardQuery = z.infer<typeof DashboardQuerySchema>;

export const MachineSummarySchema = z.object({
  machineId: z.string(),
  machineName: z.string(),
  platform: z.string().nullable(),
  agentVersion: z.string().nullable(),
  reportedTimeZone: z.string().nullable(),
  lastSeenAt: z.string(),
  lastSeq: z.number().int().nonnegative(),
  online: z.boolean(),
  providers: z.array(UsageProvider),
});
export type MachineSummary = z.infer<typeof MachineSummarySchema>;

export const MachinesPayloadSchema = z.object({
  machines: z.array(MachineSummarySchema),
  /** Days of history the Hub keeps (`HUB_RETENTION_DAYS`). */
  retentionDays: z.number().int().positive(),
});
export type MachinesPayload = z.infer<typeof MachinesPayloadSchema>;

/** The Usage screen's summary request for one machine. */
export const MachineUsageQuerySchema = UsageSummaryInput.omit({ refresh: true }).extend({
  machineId: MachineIdSchema,
  sessionPresence: z.stringbool().optional(),
});
export type MachineUsageQuery = z.infer<typeof MachineUsageQuerySchema>;

/** The Overview page's request; without a machine it covers all of them, copies counted once. */
export const UsageOverviewQuerySchema = MachineUsageQuerySchema.omit({ sessionPresence: true }).partial({ machineId: true });
export type UsageOverviewQuery = z.infer<typeof UsageOverviewQuerySchema>;

export const UsageOverviewBucketSchema = z.object({
  bucket: z.string(),
  provider: UsageProvider,
  source: UsageSource,
  costUsd: z.number().nonnegative(),
  tokens: z.number().int().nonnegative(),
});
export type UsageOverviewBucket = z.infer<typeof UsageOverviewBucketSchema>;

export const UsageOverviewSchema = z.object({
  readAt: z.string(),
  resolution: UsageResolution,
  timeZone: z.string(),
  buckets: z.array(UsageOverviewBucketSchema),
  dedupeNotes: z.array(z.string()),
});
export type UsageOverview = z.infer<typeof UsageOverviewSchema>;

export const DashboardPayloadSchema = z.object({
  generatedAt: z.string(),
  timeZone: z.string(),
  range: DashboardRangeSchema,
  resolution: UsageResolution,
  since: z.string(),
  until: z.string(),
  machines: z.array(MachineSummarySchema),
  summary: UsageSummary,
  perMachine: z.record(z.string(), UsageSummary),
  quotaHistory: QuotaHistoryOutput,
  dedupeNotes: z.array(z.string()),
});
export type DashboardPayload = z.infer<typeof DashboardPayloadSchema>;

export const WidgetQuerySchema = z.object({
  tz: z.string().min(1).max(64).default("UTC"),
  quotaDays: z.coerce.number().int().min(1).max(90).default(30),
});
export interface WidgetQuery {
  readonly tz?: string;
  readonly quotaDays?: number;
}
export type ParsedWidgetQuery = z.infer<typeof WidgetQuerySchema>;

export const WidgetPeriodTotalsSchema = z.object({
  costUsd: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  uncachedInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheCreationTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  cacheSavingsUsd: z.number().nonnegative(),
  records: z.number().int().nonnegative(),
});
export type WidgetPeriodTotals = z.infer<typeof WidgetPeriodTotalsSchema>;

export const WidgetDailyPointSchema = z.object({
  date: z.string(),
  costUsd: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type WidgetDailyPoint = z.infer<typeof WidgetDailyPointSchema>;

export const WidgetProviderShareSchema = z.object({
  provider: UsageProvider,
  costUsd: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  sharePct: z.number().min(0).max(100),
});
export type WidgetProviderShare = z.infer<typeof WidgetProviderShareSchema>;

export const WidgetActivitySummarySchema = z.object({
  totalCalls: z.number().int().nonnegative(),
  totalErrors: z.number().int().nonnegative(),
  byKind: z.object({
    tool: z.number().int().nonnegative(),
    mcp: z.number().int().nonnegative(),
    skill: z.number().int().nonnegative(),
    subagent: z.number().int().nonnegative(),
  }),
  topItems: z.array(
    z.object({
      kind: ActivityKind,
      namespace: z.string().nullable(),
      name: z.string(),
      calls: z.number().int().nonnegative(),
      errors: z.number().int().nonnegative(),
    }),
  ),
});
export type WidgetActivitySummary = z.infer<typeof WidgetActivitySummarySchema>;

export const WidgetPayloadSchema = z.object({
  generatedAt: z.string(),
  timeZone: z.string(),
  today: WidgetPeriodTotalsSchema,
  last7d: WidgetPeriodTotalsSchema,
  last30d: WidgetPeriodTotalsSchema,
  dailyTrend: z.array(WidgetDailyPointSchema),
  topProviders: z.array(WidgetProviderShareSchema),
  activityLast7d: WidgetActivitySummarySchema,
  machinesOnline: z.number().int().nonnegative(),
  machinesTotal: z.number().int().nonnegative(),
  quotaSeries: z.array(QuotaWindowSeries),
});
export type WidgetPayload = z.infer<typeof WidgetPayloadSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  version: z.string(),
  uptimeSeconds: z.number().nonnegative(),
  machinesCount: z.number().int().nonnegative(),
  now: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** Formats an epoch millisecond timestamp as a UTC hourly bucket (`YYYY-MM-DDTHH`). */
export function formatUtcHourBucket(epochMs: number): string {
  const d = new Date(epochMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hour = String(d.getUTCHours()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}`;
}

/** Parses a UTC hourly bucket (`YYYY-MM-DDTHH`) back into its epoch ms start. */
export function parseUtcHourBucketMs(bucket: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(bucket);
  if (!match) {
    throw new Error(`Invalid UTC hour bucket: ${bucket}`);
  }
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    0,
    0,
    0,
  );
}

/** Floors an epoch timestamp to the start of its UTC hour. */
export function floorToUtcHourMs(epochMs: number): number {
  const HOUR_MS = 60 * 60 * 1000;
  return Math.floor(epochMs / HOUR_MS) * HOUR_MS;
}

/** Ceils an epoch timestamp to the next UTC hour boundary (or returns it if already aligned). */
export function ceilToUtcHourMs(epochMs: number): number {
  const HOUR_MS = 60 * 60 * 1000;
  return Math.ceil(epochMs / HOUR_MS) * HOUR_MS;
}

/** Validates whether an IANA timezone string is accepted by Intl.DateTimeFormat. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Strips embedded credentials, query strings, and fragments from a Git remote URL. */
export function sanitizeRemoteUrl(remote: string | null): string | null {
  if (remote === null) return null;
  const trimmed = remote.trim();
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/([^?#]*)/i.exec(trimmed);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!;
    const body = schemeMatch[2]!;
    const slash = body.indexOf("/");
    const authority = slash === -1 ? body : body.slice(0, slash);
    const path = slash === -1 ? "" : body.slice(slash);
    const at = authority.lastIndexOf("@");
    if (at === -1) return `${scheme}://${body}`;
    const user = authority.slice(0, at).split(":", 1)[0] ?? "";
    const host = authority.slice(at + 1);
    const keepUser = scheme.toLowerCase() === "ssh" && user ? `${user}@` : "";
    return `${scheme}://${keepUser}${host}${path}`;
  }
  for (let at = trimmed.lastIndexOf("@"); at > 0; at = trimmed.lastIndexOf("@", at - 1)) {
    const userinfo = trimmed.slice(0, at);
    const hostAndPath = trimmed.slice(at + 1);
    if (/^(?:\[[0-9a-f:.]+\]|[^@:/\\\s[\]]+):[^\r\n]+$/i.test(hostAndPath)) {
      const colon = userinfo.indexOf(":");
      if (colon !== -1) {
        const user = userinfo.slice(0, colon);
        return user ? `${user}@${hostAndPath}` : hostAndPath;
      }
      return trimmed;
    }
  }
  return trimmed;
}

const ENCODED_SCP_PROJECT_KEY = /^git:[^/]+\/.*%40([^/%]+)%3a(.+)$/i;

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function canonicalKeyPath(path: string): string {
  return path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(decodeSafe(segment).toLowerCase()).toLowerCase())
    .join("/");
}

/** Ensures a persisted `git:` project key never retains embedded credentials. */
export function sanitizeProjectKey(key: string): string {
  if (!key.startsWith("git:")) return key;
  const encodedScp = ENCODED_SCP_PROJECT_KEY.exec(key);
  if (encodedScp !== null) {
    const host = decodeSafe(encodedScp[1]!).toLowerCase();
    const path = canonicalKeyPath(encodedScp[2]!);
    return `git:${host}/${path}`;
  }
  if (key.includes("@")) {
    const cleaned = sanitizeRemoteUrl(key.slice(4)) ?? key.slice(4);
    const scp = /^(?:[^@:/\\\s]+@)?(\[[0-9a-f:.]+\]|[^@:/\\\s[\]]+):(.+)$/i.exec(cleaned);
    if (scp !== null) {
      return `git:${scp[1]!.toLowerCase()}/${canonicalKeyPath(scp[2]!)}`;
    }
    const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?([^/?#]+)(\/[^?#]*)?/i.exec(cleaned);
    if (url !== null && url[2]) {
      return `git:${url[1]!.toLowerCase()}/${canonicalKeyPath(url[2])}`;
    }
    return `git:${cleaned.toLowerCase()}`;
  }
  return key;
}

export function isGenericQuotaAccountKey(provider: QuotaProvider, accountKey: string): boolean {
  const key = accountKey.trim().toLowerCase();
  return (
    key === provider ||
    key === `${provider}-local` ||
    key === `${provider}-passive` ||
    key === "default"
  );
}

/** Drops stale generic fallback series for any provider that already has named accounts. */
export function filterSupersededGenericQuotaSeries(
  series: readonly QuotaWindowSeries[],
  coveredProviders?: ReadonlySet<QuotaProvider>,
): QuotaWindowSeries[] {
  const namedProviders = new Set<QuotaProvider>(coveredProviders);
  for (const entry of series) {
    if (entry.currentRemainingPct !== null && !isGenericQuotaAccountKey(entry.provider, entry.accountKey)) {
      namedProviders.add(entry.provider);
    }
  }
  return series.filter(
    (entry) => !(namedProviders.has(entry.provider) && isGenericQuotaAccountKey(entry.provider, entry.accountKey)),
  );
}
