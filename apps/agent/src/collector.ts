import * as NodeChildProcess from "node:child_process";
import { createHash } from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import {
  claudeHomes,
  claudeLogins,
  claudeUsageReader,
  codexDirectories,
  connectCodexRpc,
  createUsageService,
  readClaudeLimits,
  readCodexQuotaSnapshot,
  scanCodexRolloutRateLimits,
  type OpenCodexRpc,
  type UsageService,
} from "paseo-token-tally/core";
import { usageReportToQuotaSnapshots } from "paseo-token-tally/contracts";
import { claudeLimitsToSnapshots } from "paseo-token-tally/quota";
import { HubClientError, type HubClient } from "@token-tally/hub-client";
import {
  HUB_SCHEMA_VERSION,
  ceilToUtcHourMs,
  hasIncompleteSource,
  isSourceAgent,
  sanitizeProjectKey,
  sanitizeRemoteUrl,
  type CreditRedemptionInput,
  type IngestPayload,
  type IngestResponse,
  type LimitsReading,
  type MachineSourceMetadata,
  type SessionHours,
  type SessionPresence,
  type SessionSummary,
  type ToolHours,
  type UploadedAgent,
  type QuotaSnapshotInput,
  UsageProvider,
  type UtcActivityBucket,
  type UtcUsageBucket,
} from "@token-tally/protocol";
import { BackoffTracker } from "./backoff.js";
import {
  resolveClaudeIdentity,
  resolveCodexIdentity,
  resolveCursorAccountId,
} from "./identity.js";
import {
  enrichAntigravityUsageReports,
  limitsFromUsageReports,
  readDefaultAntigravityEmail,
  readUsageReportsViaPaseoCli,
} from "./limits.js";
import {
  defaultPaseoQuotaHistoryDbPath,
  readPaseoQuotaHistory,
  type QuotaHistoryCursor,
} from "./paseoQuotaHistory.js";
import { SessionSources } from "./sessionSources.js";
import type { AgentStateStore } from "./state.js";
import packageJson from "../package.json" with { type: "json" };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const AGENT_VERSION = packageJson.version;

export const BACKFILL_SCHEMA_VERSION = HUB_SCHEMA_VERSION;
export const MAX_BACKFILL_CHUNK_DAYS = 30;
export const DEFAULT_UPGRADE_BACKFILL_DAYS = 180;

const ALL_PROVIDERS: readonly UsageProvider[] = UsageProvider.options;

function readMacKeychain(service: string): Promise<string | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: 10_000, encoding: "utf8" },
      (error, stdout) => {
        resolve(error ? null : stdout);
      },
    );
  });
}

export interface AgentCollectorConfig {
  readonly hubClient: HubClient;
  readonly stateStore: AgentStateStore;
  readonly dataDir: string;
  readonly machineName?: string;
  readonly home?: string;
  readonly environment?: NodeJS.ProcessEnv;
  /** Number of trailing UTC hours scanned on each periodic tick (default 48). */
  readonly lookbackHours?: number;
  /** Initial backfill window in days on first run (default 30). */
  readonly backfillDays?: number;
  /** Historical enrichment horizon in days on schema upgrades (default 180). */
  readonly upgradeBackfillDays?: number;
  /** Explicit opt-in for Cursor remote dashboard requests (P1-5; default false). */
  readonly enableCursorRemote?: boolean;
  /** Explicit opt-in for active Claude quota polling via Hub lease (P1-5; default false). */
  readonly pollClaudeQuota?: boolean;
  /** Explicit opt-in for active Codex `codex app-server` quota polling via Hub lease (P1-5; default false). */
  readonly pollCodexQuota?: boolean;
  /** Lease TTL in seconds for active quota polling (default 300). */
  readonly leaseTtlSeconds?: number;
  readonly now?: () => number;
  readonly logger?: Pick<Console, "log" | "warn" | "error">;
  /** Optional injection hooks for testing. */
  readonly usageService?: UsageService;
  readonly openCodexRpc?: OpenCodexRpc;
  /** Reads this machine's account usage reports; `paseo usage --json` when absent. */
  readonly readUsageReports?: () => Promise<readonly unknown[] | null>;
  /** Override path to the local Paseo Token Tally quota-history.sqlite database. */
  readonly paseoQuotaHistoryDbPath?: string;
  /** Maximum rows synced per tick from quota-history.sqlite (default 5000). */
  readonly quotaHistoryBatchLimit?: number;
}

const UTC_HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}$/;

/** The Hub only needs to tell sessions apart, so it never receives raw session ids. */
function sessionKey(provider: string, sessionId: string): string {
  return createHash("sha256").update(`${provider}\u0000${sessionId}`).digest("hex").slice(0, 32);
}

function defaultOpenCodexRpc(): Promise<Awaited<ReturnType<typeof connectCodexRpc>>> {
  const child = NodeChildProcess.spawn("codex", ["app-server"], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  return connectCodexRpc({
    stdin: child.stdin,
    stdout: child.stdout,
    close: async () => {
      if (!child.killed) child.kill();
    },
  });
}

function createDisabledFetchApi(): (url: string, init: RequestInit) => Promise<Response> {
  return async () =>
    new Response(
      JSON.stringify({
        error: "Cursor remote fetch disabled (pass --enable-cursor-remote to opt in)",
      }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
}

async function readLocalClaudeEmail(accountConfigPath: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await NodeFS.readFile(accountConfigPath, "utf8")) as {
      oauthAccount?: { emailAddress?: unknown };
    };
    const email = raw.oauthAccount?.emailAddress;
    return typeof email === "string" && email.includes("@") ? email.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeProjects(
  projects: NonNullable<IngestPayload["projects"]>,
): NonNullable<IngestPayload["projects"]> {
  const merged: Record<
    string,
    { name: string; root: string | null; remote: string | null; sessions?: number }
  > = {};
  for (const [key, project] of Object.entries(projects)) {
    const cleanKey = sanitizeProjectKey(key);
    const cleanRemote = sanitizeRemoteUrl(project.remote);
    const prev = merged[cleanKey];
    if (!prev) {
      merged[cleanKey] = {
        ...project,
        remote: cleanRemote,
      };
    } else {
      prev.name = prev.name || project.name;
      prev.root = prev.root ?? project.root;
      prev.remote = prev.remote ?? cleanRemote;
      if (prev.sessions !== undefined || project.sessions !== undefined) {
        prev.sessions = (prev.sessions ?? 0) + (project.sessions ?? 0);
      }
    }
  }
  return merged;
}

function dedupeQuotaSnapshotsInPlace(snapshots: QuotaSnapshotInput[]): void {
  const seen = new Set<string>();
  let write = 0;
  for (let i = 0; i < snapshots.length; i += 1) {
    const s = snapshots[i]!;
    const key = `${s.provider}\0${s.accountKey.trim().toLowerCase()}\0${s.windowId}\0${Math.round(s.capturedAtMs)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    snapshots[write] = s;
    write += 1;
  }
  snapshots.length = write;
}

function buildHourChunks(
  sinceMs: number,
  untilMs: number,
  maxChunkMs: number,
): Array<{ readonly sinceMs: number; readonly untilMs: number }> {
  const chunks: Array<{ readonly sinceMs: number; readonly untilMs: number }> = [];
  for (let start = sinceMs; start < untilMs; start += maxChunkMs) {
    chunks.push({ sinceMs: start, untilMs: Math.min(start + maxChunkMs, untilMs) });
  }
  return chunks;
}

export interface CollectTickResult {
  readonly skippedBackoff?: boolean;
  /** Uploads of this tick the Hub did not store. */
  readonly rejectedUploads: number;
  /** Hours a relabelling run left as they were, because local transcripts hold less than the Hub. */
  readonly relabelHoursKept?: number;
  readonly ingestResponse?: IngestResponse;
  readonly usageBucketCount: number;
  readonly activityBucketCount: number;
  readonly quotaSnapshotCount: number;
}

function isStored(response: IngestResponse): boolean {
  return response.accepted && !response.stale;
}

export function rejectedUploadsMessage(count: number): string {
  return `Sync failed: the Hub ignored ${count} upload(s) because it already holds a newer sequence number for this machine ID. Check that no other agent uses the same machine ID; an older Hub accepts uploads again once this agent's sequence number catches up.`;
}

export class AgentCollector {
  private readonly hubClient: HubClient;
  private readonly stateStore: AgentStateStore;
  private readonly usageService: UsageService;
  private readonly sessionSources: SessionSources;
  private readonly machineName: string;
  private readonly home: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly lookbackHours: number;
  private readonly backfillDays: number;
  private readonly upgradeBackfillDays: number;
  private readonly enableCursorRemote: boolean;
  private readonly pollClaudeQuota: boolean;
  private readonly pollCodexQuota: boolean;
  private readonly leaseTtlSeconds: number;
  private readonly now: () => number;
  private readonly logger: Pick<Console, "log" | "warn" | "error">;
  private readonly openCodexRpc: OpenCodexRpc;
  private readonly readUsageReports: () => Promise<readonly unknown[] | null>;
  private readonly paseoQuotaHistoryDbPath: string;
  private readonly quotaHistoryBatchLimit?: number;
  private readonly backoff = new BackoffTracker();

  constructor(config: AgentCollectorConfig) {
    this.hubClient = config.hubClient;
    this.stateStore = config.stateStore;
    this.machineName = config.machineName?.trim() || NodeOS.hostname();
    this.home = config.home ?? NodeOS.homedir();
    this.environment = config.environment ?? process.env;
    this.lookbackHours = Math.max(2, config.lookbackHours ?? 48);
    this.backfillDays = Math.max(1, config.backfillDays ?? 30);
    this.upgradeBackfillDays = Math.max(1, config.upgradeBackfillDays ?? DEFAULT_UPGRADE_BACKFILL_DAYS);
    this.enableCursorRemote = config.enableCursorRemote ?? false;
    this.pollClaudeQuota = config.pollClaudeQuota ?? false;
    this.pollCodexQuota = config.pollCodexQuota ?? false;
    this.leaseTtlSeconds = config.leaseTtlSeconds ?? 300;
    this.now = config.now ?? (() => Date.now());
    this.logger = config.logger ?? console;
    this.openCodexRpc = config.openCodexRpc ?? defaultOpenCodexRpc;
    this.readUsageReports = config.readUsageReports ?? (() => readUsageReportsViaPaseoCli(this.environment));
    this.paseoQuotaHistoryDbPath =
      config.paseoQuotaHistoryDbPath ??
      defaultPaseoQuotaHistoryDbPath(this.environment, this.home);
    this.quotaHistoryBatchLimit = config.quotaHistoryBatchLimit;

    this.sessionSources = new SessionSources({
      home: this.home,
      environment: this.environment,
      dataDir: config.dataDir,
    });
    this.usageService =
      config.usageService ??
      createUsageService({
        home: this.home,
        environment: this.environment,
        dataDir: config.dataDir,
        fetchJson: defaultFetchJson,
        // P1-5: Block Cursor remote calls unless explicitly enabled.
        fetchApi: this.enableCursorRemote ? undefined : createDisabledFetchApi(),
        now: this.now,
        agentDirectoryFile: this.sessionSources.file,
      });
  }

  async flush(): Promise<void> {
    await this.usageService.flush();
  }

  /**
   * Executes one full collection & ingest cycle.
   * Aligns scan window to exact UTC hour boundaries (P1-1 / P1-2), resolves real account
   * identities before requesting quota leases (P1-4), and applies backoff on errors (P1-5).
   */
  async collectOnce(options?: {
    readonly forceBackfillDays?: number;
    /** Also label the usage the Hub already has from this many days, without lowering any of it. */
    readonly relabelDays?: number;
  }): Promise<CollectTickResult> {
    const nowMs = this.now();
    if (!this.backoff.canRun("hub:ingest", nowMs)) {
      return {
        skippedBackoff: true,
        rejectedUploads: 0,
        usageBucketCount: 0,
        activityBucketCount: 0,
        quotaSnapshotCount: 0,
      };
    }

    const state = this.stateStore.get();
    const untilMs = ceilToUtcHourMs(nowMs);
    const isFreshInstall = !state.backfilledAt;

    if (isFreshInstall && options?.relabelDays !== undefined) {
      throw new Error("This agent has not synced yet, so it has nothing to relabel; run it once without --relabel-days first.");
    }

    if (isFreshInstall || options?.forceBackfillDays !== undefined) {
      return this.runInitialBackfill(
        state.machineId,
        untilMs,
        nowMs,
        options?.forceBackfillDays ?? this.backfillDays,
        isFreshInstall,
      );
    }

    const lookbackSinceMs = untilMs - this.lookbackHours * HOUR_MS;
    const normal = await this.collectAndSendSlice({
      machineId: state.machineId,
      sinceMs: lookbackSinceMs,
      untilMs,
      nowMs,
      complete: true,
      includeRealtimeExtras: true,
      passiveCodexDays: 2,
    });

    const needsUpgrade = (state.backfillVersion ?? 1) < BACKFILL_SCHEMA_VERSION;
    const hubSupportsUpgrade =
      isStored(normal.response) &&
      (normal.response.hubSchemaVersion ?? 1) >= BACKFILL_SCHEMA_VERSION;

    let rejectedUploads = isStored(normal.response) ? 0 : 1;
    if (needsUpgrade && hubSupportsUpgrade && !normal.hasIncomplete) {
      rejectedUploads += await this.runUpgradeBackfill(state.machineId, untilMs, lookbackSinceMs, nowMs);
    }

    const relabel =
      options?.relabelDays === undefined || rejectedUploads > 0
        ? undefined
        : await this.relabelHistory(state.machineId, lookbackSinceMs, nowMs, options.relabelDays);

    return {
      rejectedUploads: rejectedUploads + (relabel?.rejectedUploads ?? 0),
      ...(relabel ? { relabelHoursKept: relabel.hoursKept } : {}),
      ingestResponse: normal.response,
      usageBucketCount: normal.usageBucketCount,
      activityBucketCount: normal.activityBucketCount,
      quotaSnapshotCount: normal.quotaSnapshotCount,
    };
  }

  private async runInitialBackfill(
    machineId: string,
    untilMs: number,
    nowMs: number,
    windowDays: number,
    recordSchemaVersion: boolean,
  ): Promise<CollectTickResult> {
    const chunks = buildHourChunks(
      untilMs - windowDays * DAY_MS,
      untilMs,
      MAX_BACKFILL_CHUNK_DAYS * DAY_MS,
    );
    let allClean = true;
    let rejectedUploads = 0;
    let lastResponse: IngestResponse | undefined;
    let usageBucketCount = 0;
    let activityBucketCount = 0;
    let quotaSnapshotCount = 0;

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const result = await this.collectAndSendSlice({
        machineId,
        sinceMs: chunk.sinceMs,
        untilMs: chunk.untilMs,
        nowMs,
        complete: true,
        includeRealtimeExtras: i === chunks.length - 1,
        passiveCodexDays: Math.min(windowDays, 30),
      });
      lastResponse = result.response;
      usageBucketCount += result.usageBucketCount;
      activityBucketCount += result.activityBucketCount;
      quotaSnapshotCount += result.quotaSnapshotCount;
      if (!isStored(result.response)) rejectedUploads += 1;
      if (!isStored(result.response) || result.hasIncomplete) allClean = false;
    }

    if (allClean && lastResponse) {
      // Only mark backfillVersion on a fresh install; forced refreshes stay separate from 180d upgrade completion.
      this.stateStore.markBackfilled(
        new Date(nowMs).toISOString(),
        recordSchemaVersion ? (lastResponse.hubSchemaVersion ?? 1) : undefined,
      );
    }

    return {
      rejectedUploads,
      ingestResponse: lastResponse,
      usageBucketCount,
      activityBucketCount,
      quotaSnapshotCount,
    };
  }

  private async runUpgradeBackfill(
    machineId: string,
    untilMs: number,
    lookbackSinceMs: number,
    nowMs: number,
  ): Promise<number> {
    const targetDays = Math.max(this.backfillDays, this.upgradeBackfillDays);
    const histSinceMs = untilMs - targetDays * DAY_MS;
    const chunks = buildHourChunks(histSinceMs, lookbackSinceMs, MAX_BACKFILL_CHUNK_DAYS * DAY_MS);

    for (const chunk of chunks) {
      const res = await this.collectAndSendSlice({
        machineId,
        sinceMs: chunk.sinceMs,
        untilMs: chunk.untilMs,
        nowMs,
        complete: false,
        includeRealtimeExtras: false,
        passiveCodexDays: 0,
      });
      if (!isStored(res.response)) return 1;
      const isV2 = (res.response.hubSchemaVersion ?? 1) >= BACKFILL_SCHEMA_VERSION;
      if (!isV2 || res.hasIncomplete) return 0;
    }

    this.stateStore.markBackfilled(new Date(nowMs).toISOString(), BACKFILL_SCHEMA_VERSION);
    return 0;
  }

  private async relabelHistory(
    machineId: string,
    untilMs: number,
    nowMs: number,
    days: number,
  ): Promise<{ readonly rejectedUploads: number; readonly hoursKept: number }> {
    let hoursKept = 0;
    for (const chunk of buildHourChunks(untilMs - days * DAY_MS, untilMs, MAX_BACKFILL_CHUNK_DAYS * DAY_MS)) {
      const { response } = await this.collectAndSendSlice({
        machineId,
        sinceMs: chunk.sinceMs,
        untilMs: chunk.untilMs,
        nowMs,
        complete: false,
        relabel: true,
        includeRealtimeExtras: false,
        passiveCodexDays: 0,
      });
      if (!isStored(response)) return { rejectedUploads: 1, hoursKept };
      if (response.hoursKept === undefined) {
        throw new Error("This Hub cannot relabel stored usage; update it first. Nothing it holds was changed.");
      }
      hoursKept += response.hoursKept;
    }
    return { rejectedUploads: 0, hoursKept };
  }

  private async collectAndSendSlice(params: {
    readonly machineId: string;
    readonly sinceMs: number;
    readonly untilMs: number;
    readonly nowMs: number;
    readonly complete: boolean;
    readonly relabel?: boolean;
    readonly includeRealtimeExtras: boolean;
    readonly passiveCodexDays: number;
  }): Promise<{
    readonly response: IngestResponse;
    readonly hasIncomplete: boolean;
    readonly usageBucketCount: number;
    readonly activityBucketCount: number;
    readonly quotaSnapshotCount: number;
  }> {
    const { machineId, sinceMs, untilMs, nowMs, complete, includeRealtimeExtras, passiveCodexDays } =
      params;
    const sinceUtc = new Date(sinceMs).toISOString();
    const untilUtc = new Date(untilMs).toISOString();

    try {
      await this.sessionSources.refresh();
    } catch (error) {
      this.logger.warn("[agent] Usage sources could not be saved; new sessions stay unidentified:", error);
    }
    const summary: SessionSummary = await this.usageService.readSummary({
      since: sinceUtc,
      until: untilUtc,
      resolution: "hour",
      timeZone: "UTC",
      sessionPresence: true,
    });

    const reportedProviders: UsageProvider[] = this.enableCursorRemote
      ? [...ALL_PROVIDERS]
      : ALL_PROVIDERS.filter((p) => p !== "cursor");
    const allowedProviderSet = new Set<UsageProvider>(reportedProviders);

    const usageBuckets: UtcUsageBucket[] = summary.buckets
      .filter((b): b is UtcUsageBucket => allowedProviderSet.has(b.provider) && UTC_HOUR.test(b.bucket))
      .map((b) => (b.project ? { ...b, project: sanitizeProjectKey(b.project) } : b));
    const activityBuckets: UtcActivityBucket[] = (summary.activityBuckets ?? [])
      .filter(
        (a): a is UtcActivityBucket => allowedProviderSet.has(a.provider) && UTC_HOUR.test(a.bucket),
      )
      .map((a) => (a.project ? { ...a, project: sanitizeProjectKey(a.project) } : a));
    const inHours = <S extends Pick<SessionPresence, "provider" | "sessionId" | "buckets" | "attribution">, T>(
      sessions: readonly S[],
      amountsOf: (session: S, inHour: (values: readonly number[]) => number[]) => T,
    ) =>
      sessions.flatMap((s) => {
        const isHour = (_: unknown, i: number) => UTC_HOUR.test(s.buckets[i]!);
        const hours = s.buckets.filter(isHour);
        if (!allowedProviderSet.has(s.provider) || hours.length === 0) return [];
        const attribution = s.attribution
          ? {
              ...s.attribution,
              project: s.attribution.project ? sanitizeProjectKey(s.attribution.project) : null,
            }
          : null;
        return [
          {
            provider: s.provider,
            session: sessionKey(s.provider, s.sessionId),
            hours,
            ...amountsOf(s, (values) => values.filter(isHour)),
            attribution,
          },
        ];
      });
    const presence: readonly SessionPresence[] = summary.sessionPresence ?? [];
    const sessionHours: SessionHours[] = inHours(presence, (s, inHour) => ({
      ...(s.tokens ? { tokens: inHour(s.tokens) } : {}),
      ...(s.firstAtMs ? { firstAtMs: inHour(s.firstAtMs) } : {}),
    }));
    const toolHours: ToolHours[] = inHours(summary.toolPresence ?? [], (s, inHour) => ({
      calls: inHour(s.calls),
      results: inHour(s.results),
      firstAtMs: inHour(s.firstAtMs),
    }));
    const agents: Record<string, UploadedAgent> = {};
    for (const [id, { sessions: _sessions, childSessions: _children, ...agent }] of Object.entries(
      summary.agents ?? {},
    )) {
      if (isSourceAgent(id)) continue;
      agents[id] = {
        ...agent,
        project: agent.project ? sanitizeProjectKey(agent.project) : null,
      };
    }

    const cursorAccountId = this.enableCursorRemote
      ? await resolveCursorAccountId(this.environment, this.home)
      : undefined;

    const sources: MachineSourceMetadata[] = summary.sources
      .filter((s) => allowedProviderSet.has(s.provider))
      .map((s) => ({
        provider: s.provider,
        sourceId: s.storeId ? `${s.provider}:${s.storeId}` : `${s.provider}:${machineId}`,
        ...(s.storeId ? { storeId: s.storeId } : {}),
        ...(s.provider === "cursor" && cursorAccountId ? { accountId: cursorAccountId } : {}),
        status: s.status,
        sessions: s.sessions,
        scannedFiles: s.scannedFiles,
        message: s.message,
      }));
    const hasIncomplete = sources.some(hasIncompleteSource);

    let limits: LimitsReading[] | null = null;
    const quotaSnapshots: QuotaSnapshotInput[] = [];
    const creditRedemptions: CreditRedemptionInput[] = [];
    let quotaHistoryCursor: QuotaHistoryCursor | null = null;

    if (includeRealtimeExtras) {
      const defaultAntigravityEmail = readDefaultAntigravityEmail(this.home);
      const rawReports = await this.readUsageReports().catch(() => null);
      const usageReports = rawReports
        ? enrichAntigravityUsageReports(rawReports, defaultAntigravityEmail)
        : null;
      limits = usageReports ? limitsFromUsageReports(usageReports) : null;
      // Sync: the plugin records every pushed usage report this way (shared/contracts/quotaSnapshots.ts).
      for (const report of usageReports ?? []) {
        quotaSnapshots.push(...usageReportToQuotaSnapshots(report));
      }
      quotaHistoryCursor = await this.collectQuotaSnapshots(
        machineId,
        nowMs,
        passiveCodexDays,
        quotaSnapshots,
        creditRedemptions,
        defaultAntigravityEmail,
      );
      dedupeQuotaSnapshotsInPlace(quotaSnapshots);
    }

    const seq = this.stateStore.nextSeq();
    const reportedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

    const payload: IngestPayload = {
      schemaVersion: 1,
      machineId,
      machineName: this.machineName,
      platform: process.platform,
      agentVersion: AGENT_VERSION,
      seq,
      sentAt: new Date(nowMs).toISOString(),
      reportedTimeZone,
      coverage: {
        sinceUtc,
        untilUtc,
        complete,
        ...(params.relabel ? { relabel: true } : {}),
      },
      providers: reportedProviders,
      usageBuckets,
      activityBuckets,
      ...(summary.projects ? { projects: sanitizeProjects(summary.projects) } : {}),
      ...(summary.sessionPresence ? { sessionHours } : {}),
      ...(summary.toolPresence ? { toolHours } : {}),
      ...(summary.agents ? { agents } : {}),
      ...(limits ? { limits } : {}),
      sources,
      quotaSnapshots,
      creditRedemptions,
    };

    try {
      let response = await this.hubClient.ingest(payload);
      if (response.stale && response.lastSeq !== undefined) {
        response = await this.hubClient.ingest({
          ...payload,
          seq: this.stateStore.nextSeq(response.lastSeq),
        });
      }
      this.backoff.recordSuccess("hub:ingest");
      if (isStored(response) && quotaHistoryCursor !== null) {
        this.stateStore.markQuotaHistorySynced(quotaHistoryCursor);
      }
      return {
        response,
        hasIncomplete,
        usageBucketCount: usageBuckets.length,
        activityBucketCount: activityBuckets.length,
        quotaSnapshotCount: quotaSnapshots.length,
      };
    } catch (error) {
      if (error instanceof HubClientError) {
        const kind =
          error.code === "auth"
            ? "auth"
            : error.code === "rate_limited"
              ? "rate_limited"
              : "transient";
        const delayMs = this.backoff.recordFailure(
          "hub:ingest",
          kind,
          nowMs,
          error.retryAfterSeconds,
        );
        this.logger.error(
          `[agent] Hub ingest failed (${error.code}); backing off for ${Math.round(delayMs / 1000)}s: ${error.message}`,
        );
      } else {
        const delayMs = this.backoff.recordFailure("hub:ingest", "transient", nowMs);
        this.logger.error(
          `[agent] Hub ingest failed; backing off for ${Math.round(delayMs / 1000)}s:`,
          error,
        );
      }
      throw error;
    }
  }

  private async collectQuotaSnapshots(
    machineId: string,
    nowMs: number,
    passiveCodexDays: number,
    quotaSnapshots: QuotaSnapshotInput[],
    creditRedemptions: CreditRedemptionInput[],
    defaultAntigravityEmail: string | null,
  ): Promise<QuotaHistoryCursor | null> {
    const codexDirs = codexDirectories(this.environment, this.home);
    const codexIdentity = await resolveCodexIdentity({ codexDirs, machineId });

    const state = this.stateStore.get();
    const minCapturedAtMs = nowMs - Math.max(this.backfillDays, this.upgradeBackfillDays) * DAY_MS;
    const pluginHistory = readPaseoQuotaHistory({
      dbPath: this.paseoQuotaHistoryDbPath,
      afterSnapshotRowid: state.quotaHistorySnapshotRowid ?? 0,
      afterRedemptionRowid: state.quotaHistoryRedemptionRowid ?? 0,
      minCapturedAtMs,
      codexAccountKey: codexIdentity.accountKey,
      codexAccountLabel: codexIdentity.accountLabel,
      antigravityAccountEmail: defaultAntigravityEmail,
      batchLimit: this.quotaHistoryBatchLimit,
    });
    quotaSnapshots.push(...pluginHistory.snapshots);
    creditRedemptions.push(...pluginHistory.creditRedemptions);

    // Passive Codex rollout scanning (local read-only, zero network calls).
    try {
      const passiveSinceMs = nowMs - passiveCodexDays * DAY_MS;
      const passiveSnapshots = await scanCodexRolloutRateLimits({
        environment: this.environment,
        home: this.home,
        sinceMs: passiveSinceMs,
        accountKey: codexIdentity.accountKey,
      });
      for (const snap of passiveSnapshots) {
        quotaSnapshots.push({
          ...snap,
          accountKey: codexIdentity.accountKey,
          accountLabel: codexIdentity.accountLabel,
        });
      }
    } catch (error) {
      this.logger.warn("[agent] Passive Codex rollout scan failed:", error);
    }

    // Optional active Codex CLI polling (P1-4: identity resolved first, lease checked before spawn).
    if (this.pollCodexQuota && this.backoff.canRun(`quota:codex:${codexIdentity.accountKey}`, nowMs)) {
      await this.tryPollCodexQuota(machineId, codexIdentity.accountKey, nowMs, quotaSnapshots);
    }

    // Optional active Claude quota polling (P1-5: lease key never leaks raw directory paths).
    if (this.pollClaudeQuota) {
      await this.tryPollClaudeQuotas(machineId, nowMs, quotaSnapshots);
    }

    return pluginHistory.nextCursor;
  }

  private async tryPollCodexQuota(
    machineId: string,
    accountKey: string,
    nowMs: number,
    out: QuotaSnapshotInput[],
  ): Promise<void> {
    const backoffKey = `quota:codex:${accountKey}`;
    try {
      const lease = await this.hubClient.acquireLease({
        provider: "codex",
        accountKey,
        machineId,
        ttlSeconds: this.leaseTtlSeconds,
      });
      if (!lease.granted) return;

      const live = await readCodexQuotaSnapshot(this.openCodexRpc, nowMs);
      for (const snap of live.snapshots) {
        out.push({
          ...snap,
          // Unify live CLI key with passive rollout key when identified.
          accountKey: snap.accountKey === "codex-local" ? accountKey : snap.accountKey,
        });
      }
      this.backoff.recordSuccess(backoffKey);
    } catch (error) {
      const delayMs = this.backoff.recordFailure(backoffKey, "transient", nowMs);
      this.logger.warn(
        `[agent] Active Codex quota poll failed; backing off ${Math.round(delayMs / 1000)}s:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  private async tryPollClaudeQuotas(
    machineId: string,
    nowMs: number,
    out: QuotaSnapshotInput[],
  ): Promise<void> {
    try {
      const homes = await claudeHomes({ environment: this.environment, home: this.home });
      const logins = claudeLogins(this.home, homes);
      const readUsage = claudeUsageReader({
        platform: process.platform,
        now: this.now,
        version: async () => "2.1.0",
        readText: async (filePath) => {
          try {
            return await NodeFS.readFile(filePath, "utf8");
          } catch {
            return null;
          }
        },
        readKeychain: readMacKeychain,
        fetch: globalThis.fetch,
      });
      for (const login of logins) {
        const localEmail = await readLocalClaudeEmail(login.accountConfigPath);
        const identity = resolveClaudeIdentity({
          email: localEmail,
          configDir: login.configDir,
          machineId,
        });
        const backoffKey = `quota:claude:${identity.accountKey}`;
        if (!this.backoff.canRun(backoffKey, nowMs)) continue;

        try {
          const lease = await this.hubClient.acquireLease({
            provider: "claude",
            accountKey: identity.accountKey,
            machineId,
            ttlSeconds: this.leaseTtlSeconds,
          });
          if (!lease.granted) continue;

          const limits = await readClaudeLimits([login], readUsage);
          const snapshots = claudeLimitsToSnapshots(limits, nowMs).map((snap) => ({
            ...snap,
            accountKey: identity.accountKey,
            accountLabel: identity.accountLabel,
          }));
          out.push(...snapshots);
          this.backoff.recordSuccess(backoffKey);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const kind = msg.includes("429")
            ? "rate_limited"
            : msg.includes("401") || msg.includes("403")
              ? "auth"
              : "transient";
          const delayMs = this.backoff.recordFailure(backoffKey, kind, nowMs);
          this.logger.warn(
            `[agent] Active Claude quota poll failed for ${identity.accountLabel}; backing off ${Math.round(delayMs / 1000)}s: ${msg}`,
          );
        }
      }
    } catch (error) {
      this.logger.warn("[agent] Claude login discovery failed:", error);
    }
  }
}

export interface AgentLoopHandle {
  stop(): Promise<void>;
}

/**
 * Non-overlapping scheduler (P2-2): schedules the next tick only AFTER the current tick settles.
 */
export function startAgentLoop(
  collector: AgentCollector,
  intervalMs: number,
  logger: Pick<Console, "log" | "warn" | "error"> = console,
): AgentLoopHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      runTick();
    }, intervalMs);
  };

  const runTick = () => {
    if (stopped) return;
    inFlight = (async () => {
      try {
        const res = await collector.collectOnce();
        if (res.skippedBackoff) {
          logger.log("[agent] Tick skipped due to active backoff.");
        } else if (res.rejectedUploads > 0) {
          logger.error(`[agent] ${rejectedUploadsMessage(res.rejectedUploads)}`);
        } else {
          logger.log(
            `[agent] Synced seq=${res.ingestResponse?.seq ?? "?"} usageBuckets=${res.usageBucketCount} activityBuckets=${res.activityBucketCount} quotaSnapshots=${res.quotaSnapshotCount}`,
          );
        }
      } catch {
        // Error already logged with backoff details inside collectOnce.
      } finally {
        inFlight = null;
        scheduleNext();
      }
    })();
  };

  runTick();

  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight) {
        await inFlight;
      }
      await collector.flush();
    },
  };
}
