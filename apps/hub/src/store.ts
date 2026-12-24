import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { QuotaHistoryStore } from "paseo-token-tally/quota";
import {
  HUB_SCHEMA_VERSION,
  filterSupersededGenericQuotaSeries,
  hasIncompleteSource,
  parseUtcHourBucketMs,
  sanitizeProjectKey,
  sanitizeRemoteUrl,
  type ActivityBucket,
  type ActivityKind,
  type DashboardPayload,
  type IngestPayload,
  type IngestResponse,
  type LimitsPayload,
  type LimitsReading,
  type LeaseResponse,
  type MachineSummary,
  isSourceAgent,
  type SessionPresence,
  type SessionSummary,
  type ToolPresence,
  sourceOfAgent,
  type MachineUsageQuery,
  type UsageOverview,
  type UsageOverviewBucket,
  type UsageOverviewQuery,
  type ParsedDashboardQuery,
  type ParsedLeaseRequest,
  type ParsedWidgetQuery,
  type ProviderSource,
  type QuotaHistoryInput,
  type QuotaHistoryOutput,
  type UsageAgent,
  type UsageBucket,
  type UsageProject,
  type UsageProvider,
  type UsageResolution,
  type UsageSummary,
  type WidgetDailyPoint,
  type WidgetPayload,
  type WidgetPeriodTotals,
  type WidgetProviderShare,
} from "@token-tally/protocol";
import { findDuplicates, type Duplicates, type SessionHourRow } from "./dedupe.js";
import { splitStoredHours } from "./relabel.js";
import {
  formatBucketInTimeZone,
  resolveRangeWindow,
  shiftLocalDayStartMs,
  startOfLocalDayMs,
} from "./timezone.js";

interface CoalescedUsageRow {
  bucket: string;
  bucketMs: number;
  provider: UsageProvider;
  model: string;
  project: string;
  agent: string;
  totals: {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
    reasoningTokens: number;
  };
  costUsd: number;
  categoryCostUsd: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  };
  cacheSavingsUsd: number;
  records: number;
  unpricedRecords: number;
  unpricedTokens: number;
  pricedCachedInputTokens: number | null;
  fastCostUsd: number;
  ultrafastCostUsd: number;
  speedPremiumUsd: number;
}

interface CoalescedActivityRow {
  bucket: string;
  bucketMs: number;
  provider: UsageProvider;
  project: string;
  agent: string;
  kind: ActivityKind;
  namespace: string;
  name: string;
  calls: number;
  errors: number;
  durationMs: number;
  durationCount: number | null;
  estInputTokens: number;
  estOutputTokens: number;
}

function coalesceIngestUsageBuckets(
  buckets: IngestPayload["usageBuckets"],
  writableProviders: ReadonlySet<UsageProvider>,
  sinceMs: number,
  untilMs: number,
): CoalescedUsageRow[] {
  const merged = new Map<string, CoalescedUsageRow>();
  for (const b of buckets) {
    if (!writableProviders.has(b.provider)) continue;
    const bucketMs = parseUtcHourBucketMs(b.bucket);
    if (bucketMs < sinceMs || bucketMs >= untilMs) continue;
    const project = b.project ? sanitizeProjectKey(b.project) : "";
    const agent = b.agent ?? "";
    const key = `${b.provider}\0${b.bucket}\0${b.model}\0${project}\0${agent}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        bucket: b.bucket,
        bucketMs,
        provider: b.provider,
        model: b.model,
        project,
        agent,
        totals: { ...b.totals },
        costUsd: b.costUsd,
        categoryCostUsd: { ...b.categoryCostUsd },
        cacheSavingsUsd: b.cacheSavingsUsd,
        records: b.records,
        unpricedRecords: b.unpricedRecords,
        unpricedTokens: b.unpricedTokens ?? 0,
        pricedCachedInputTokens: b.pricedCachedInputTokens ?? null,
        fastCostUsd: b.fastCostUsd ?? 0,
        ultrafastCostUsd: b.ultrafastCostUsd ?? 0,
        speedPremiumUsd: b.speedPremiumUsd ?? 0,
      });
      continue;
    }
    if (existing.pricedCachedInputTokens !== null || b.pricedCachedInputTokens !== undefined) {
      const priorPriced = existing.pricedCachedInputTokens ?? existing.totals.cachedInputTokens;
      existing.pricedCachedInputTokens =
        priorPriced + (b.pricedCachedInputTokens ?? b.totals.cachedInputTokens);
    }
    existing.totals.uncachedInputTokens += b.totals.uncachedInputTokens;
    existing.totals.cachedInputTokens += b.totals.cachedInputTokens;
    existing.totals.cacheCreationTokens += b.totals.cacheCreationTokens;
    existing.totals.outputTokens += b.totals.outputTokens;
    existing.totals.reasoningTokens += b.totals.reasoningTokens;
    existing.costUsd += b.costUsd;
    existing.categoryCostUsd.input += b.categoryCostUsd.input;
    existing.categoryCostUsd.cacheRead += b.categoryCostUsd.cacheRead;
    existing.categoryCostUsd.cacheWrite += b.categoryCostUsd.cacheWrite;
    existing.categoryCostUsd.output += b.categoryCostUsd.output;
    existing.cacheSavingsUsd += b.cacheSavingsUsd;
    existing.records += b.records;
    existing.unpricedRecords += b.unpricedRecords;
    existing.unpricedTokens += b.unpricedTokens ?? 0;
    existing.fastCostUsd += b.fastCostUsd ?? 0;
    existing.ultrafastCostUsd += b.ultrafastCostUsd ?? 0;
    existing.speedPremiumUsd += b.speedPremiumUsd ?? 0;
  }
  return [...merged.values()];
}

function coalesceIngestActivityBuckets(
  buckets: IngestPayload["activityBuckets"],
  writableProviders: ReadonlySet<UsageProvider>,
  sinceMs: number,
  untilMs: number,
): CoalescedActivityRow[] {
  interface Entry {
    row: CoalescedActivityRow;
    durationCountSum: number;
    hasExplicitDurationCount: boolean;
  }
  const merged = new Map<string, Entry>();
  for (const a of buckets) {
    if (!writableProviders.has(a.provider)) continue;
    const bucketMs = parseUtcHourBucketMs(a.bucket);
    if (bucketMs < sinceMs || bucketMs >= untilMs) continue;
    const project = a.project ? sanitizeProjectKey(a.project) : "";
    const agent = a.agent ?? "";
    const namespace = a.namespace ?? "";
    const key = `${a.provider}\0${a.bucket}\0${project}\0${agent}\0${a.kind}\0${namespace}\0${a.name}`;
    const durationMs = a.durationMs ?? 0;
    const rowDurationCount = a.durationCount ?? (durationMs > 0 ? a.calls : 0);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        row: {
          bucket: a.bucket,
          bucketMs,
          provider: a.provider,
          project,
          agent,
          kind: a.kind,
          namespace,
          name: a.name,
          calls: a.calls,
          errors: a.errors,
          durationMs,
          durationCount: null,
          estInputTokens: a.estInputTokens ?? 0,
          estOutputTokens: a.estOutputTokens ?? 0,
        },
        durationCountSum: rowDurationCount,
        hasExplicitDurationCount: a.durationCount !== undefined,
      });
      continue;
    }
    existing.row.calls += a.calls;
    existing.row.errors += a.errors;
    existing.row.durationMs += durationMs;
    existing.row.estInputTokens += a.estInputTokens ?? 0;
    existing.row.estOutputTokens += a.estOutputTokens ?? 0;
    existing.durationCountSum += rowDurationCount;
    if (a.durationCount !== undefined) existing.hasExplicitDurationCount = true;
  }
  return [...merged.values()].map(({ row, durationCountSum, hasExplicitDurationCount }) => ({
    ...row,
    durationCount:
      hasExplicitDurationCount || (row.durationMs > 0 && durationCountSum !== row.calls)
        ? durationCountSum
        : null,
  }));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface HubStoreOptions {
  readonly dbPath: string;
  readonly retentionDays?: number;
  readonly machineOnlineWindowMs?: number;
}

export interface RawUsageRow {
  machine_id: string;
  provider: UsageProvider;
  bucket_utc: string;
  bucket_ms: number;
  model: string;
  project: string;
  agent: string;
  uncached_input_tokens: number;
  cached_input_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number;
  cost_input: number;
  cost_cache_read: number;
  cost_cache_write: number;
  cost_output: number;
  cache_savings_usd: number;
  records: number;
  unpriced_records: number;
  unpriced_tokens: number;
  priced_cached_input_tokens: number | null;
  fast_cost_usd: number;
  ultrafast_cost_usd: number;
  speed_premium_usd: number;
}

export interface RawActivityRow {
  machine_id: string;
  provider: UsageProvider;
  bucket_utc: string;
  bucket_ms: number;
  project: string;
  agent: string;
  kind: ActivityKind;
  namespace: string;
  name: string;
  calls: number;
  errors: number;
  duration_ms: number;
  duration_count: number | null;
  est_input_tokens: number;
  est_output_tokens: number;
}

export interface RawSourceRow {
  machine_id: string;
  provider: UsageProvider;
  source_id: string;
  store_id: string | null;
  account_id: string | null;
  status: "ok" | "missing" | "failed";
  sessions: number;
  scanned_files: number;
  message: string | null;
  updated_at_ms: number;
}

interface RawProjectRow {
  machine_id: string;
  project_key: string;
  name: string;
  root: string | null;
  remote: string | null;
  sessions: number;
}

interface WindowSessions {
  readonly byProvider: ReadonlyMap<string, number>;
  readonly byProject: ReadonlyMap<string, number>;
  readonly byAgent: ReadonlyMap<string, { readonly sessions: number; readonly childSessions: number }>;
  readonly outside: number;
}

function emptyPeriodTotals(): WidgetPeriodTotals {
  return {
    costUsd: 0,
    totalTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheSavingsUsd: 0,
    records: 0,
  };
}

function rowTotalTokens(row: RawUsageRow): number {
  return (
    row.uncached_input_tokens +
    row.cached_input_tokens +
    row.cache_creation_tokens +
    row.output_tokens
  );
}

function addRowToPeriod(target: WidgetPeriodTotals, row: RawUsageRow): WidgetPeriodTotals {
  return {
    costUsd: target.costUsd + row.cost_usd,
    totalTokens: target.totalTokens + rowTotalTokens(row),
    uncachedInputTokens: target.uncachedInputTokens + row.uncached_input_tokens,
    cachedInputTokens: target.cachedInputTokens + row.cached_input_tokens,
    cacheCreationTokens: target.cacheCreationTokens + row.cache_creation_tokens,
    outputTokens: target.outputTokens + row.output_tokens,
    reasoningTokens: target.reasoningTokens + row.reasoning_tokens,
    cacheSavingsUsd: target.cacheSavingsUsd + row.cache_savings_usd,
    records: target.records + row.records,
  };
}

export class HubStore {
  private readonly db: DatabaseSync;
  private readonly quotaStore: QuotaHistoryStore;
  readonly retentionDays: number;
  private readonly machineOnlineWindowMs: number;

  constructor(options: HubStoreOptions) {
    this.retentionDays = options.retentionDays ?? 180;
    this.machineOnlineWindowMs = options.machineOnlineWindowMs ?? 15 * 60 * 1000;
    if (options.dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS machines (
        machine_id TEXT PRIMARY KEY,
        machine_name TEXT NOT NULL,
        platform TEXT,
        agent_version TEXT,
        reported_time_zone TEXT,
        last_seen_ms INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS machine_sources (
        machine_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        source_id TEXT NOT NULL,
        store_id TEXT,
        account_id TEXT,
        status TEXT NOT NULL,
        sessions INTEGER NOT NULL DEFAULT 0,
        scanned_files INTEGER NOT NULL DEFAULT 0,
        message TEXT,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (machine_id, provider, source_id)
      );
      CREATE INDEX IF NOT EXISTS idx_machine_sources_store
        ON machine_sources (provider, store_id);
      CREATE INDEX IF NOT EXISTS idx_machine_sources_account
        ON machine_sources (provider, account_id);

      CREATE TABLE IF NOT EXISTS machine_projects (
        machine_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        name TEXT NOT NULL,
        root TEXT,
        remote TEXT,
        sessions INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (machine_id, project_key)
      );

      CREATE TABLE IF NOT EXISTS usage_buckets (
        machine_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        bucket_utc TEXT NOT NULL,
        bucket_ms INTEGER NOT NULL,
        model TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT '',
        agent TEXT NOT NULL DEFAULT '',
        uncached_input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL,
        cache_creation_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        cost_input REAL NOT NULL,
        cost_cache_read REAL NOT NULL,
        cost_cache_write REAL NOT NULL,
        cost_output REAL NOT NULL,
        cache_savings_usd REAL NOT NULL,
        records INTEGER NOT NULL,
        unpriced_records INTEGER NOT NULL,
        unpriced_tokens INTEGER NOT NULL DEFAULT 0,
        priced_cached_input_tokens INTEGER,
        fast_cost_usd REAL NOT NULL DEFAULT 0,
        ultrafast_cost_usd REAL NOT NULL DEFAULT 0,
        speed_premium_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (machine_id, provider, bucket_utc, model, project, agent)
      );
      CREATE INDEX IF NOT EXISTS idx_usage_buckets_range
        ON usage_buckets (machine_id, provider, bucket_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_buckets_time
        ON usage_buckets (bucket_ms, provider);

      CREATE TABLE IF NOT EXISTS activity_buckets (
        machine_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        bucket_utc TEXT NOT NULL,
        bucket_ms INTEGER NOT NULL,
        project TEXT NOT NULL DEFAULT '',
        agent TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        namespace TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        calls INTEGER NOT NULL,
        errors INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        duration_count INTEGER,
        est_input_tokens INTEGER NOT NULL DEFAULT 0,
        est_output_tokens INTEGER NOT NULL DEFAULT 0,
        has_sessions INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (machine_id, provider, bucket_utc, project, agent, kind, namespace, name)
      );
      CREATE INDEX IF NOT EXISTS idx_activity_buckets_range
        ON activity_buckets (machine_id, provider, bucket_ms);
      CREATE INDEX IF NOT EXISTS idx_activity_buckets_time
        ON activity_buckets (bucket_ms, provider);

      CREATE TABLE IF NOT EXISTS session_hours (
        machine_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        bucket_ms INTEGER NOT NULL,
        session TEXT NOT NULL,
        attributed INTEGER NOT NULL,
        project TEXT,
        agent TEXT,
        inherited INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER,
        first_at_ms INTEGER,
        PRIMARY KEY (machine_id, provider, bucket_ms, session)
      );
      CREATE INDEX IF NOT EXISTS idx_session_hours_range
        ON session_hours (machine_id, bucket_ms);

      CREATE TABLE IF NOT EXISTS tool_hours (
        machine_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        bucket_ms INTEGER NOT NULL,
        session TEXT NOT NULL,
        attributed INTEGER NOT NULL,
        project TEXT,
        agent TEXT,
        inherited INTEGER NOT NULL,
        calls INTEGER NOT NULL,
        results INTEGER NOT NULL,
        first_at_ms INTEGER NOT NULL,
        PRIMARY KEY (machine_id, provider, bucket_ms, session)
      );
      CREATE INDEX IF NOT EXISTS idx_tool_hours_range
        ON tool_hours (machine_id, bucket_ms);

      CREATE TABLE IF NOT EXISTS machine_agents (
        machine_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT,
        provider TEXT NOT NULL,
        project TEXT,
        workspace TEXT,
        parent_id TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (machine_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS machine_limits (
        machine_id TEXT NOT NULL,
        reading_id TEXT NOT NULL,
        fetched_at_ms INTEGER NOT NULL,
        reading_json TEXT NOT NULL,
        PRIMARY KEY (machine_id, reading_id)
      );

      CREATE TABLE IF NOT EXISTS poll_leases (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        holder_machine_id TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (provider, account_key)
      );
    `);

    this.migrateColumns();
    this.quotaStore = new QuotaHistoryStore({ db: this.db, ownsDb: false }, this.retentionDays);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as unknown as Array<{ name: string }>;
    if (columns.some((c) => c.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private migrateColumns(): void {
    // Keep priced_cached_input_tokens and duration_count nullable with no default so legacy rows stay NULL.
    this.ensureColumn("usage_buckets", "priced_cached_input_tokens", "INTEGER");
    this.ensureColumn("usage_buckets", "fast_cost_usd", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("usage_buckets", "ultrafast_cost_usd", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("usage_buckets", "speed_premium_usd", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("activity_buckets", "duration_count", "INTEGER");
    this.ensureColumn("activity_buckets", "est_input_tokens", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("activity_buckets", "est_output_tokens", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("activity_buckets", "has_sessions", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("session_hours", "tokens", "INTEGER");
    this.ensureColumn("session_hours", "first_at_ms", "INTEGER");
  }

  close(): void {
    this.quotaStore.close();
    this.db.close();
  }

  countMachines(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM machines`).get() as { cnt: number };
    return Number(row.cnt);
  }

  /**
   * Atomically ingests a machine's UTC-hourly snapshot (P1-1, P1-2, P1-3, P1-4).
   * Rejects out-of-order stale snapshots where `seq <= lastSeq`.
   */
  ingest(payload: IngestPayload, nowMs: number = Date.now()): IngestResponse {
    const sinceMs = Date.parse(payload.coverage.sinceUtc);
    const untilMs = Date.parse(payload.coverage.untilUtc);

    let stale = false;
    let lastSeq = payload.seq;
    let usageBucketsReplaced = 0;
    let activityBucketsReplaced = 0;
    let hoursKept: number | undefined;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(`SELECT last_seq FROM machines WHERE machine_id = ?`)
        .get(payload.machineId) as { last_seq: number } | undefined;

      if (existing && payload.seq <= Number(existing.last_seq)) {
        stale = true;
        lastSeq = Number(existing.last_seq);
        this.db.exec("COMMIT");
      } else {
        this.db
          .prepare(
            `INSERT INTO machines (
              machine_id, machine_name, platform, agent_version,
              reported_time_zone, last_seen_ms, last_seq
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(machine_id) DO UPDATE SET
              machine_name = excluded.machine_name,
              platform = COALESCE(excluded.platform, machines.platform),
              agent_version = COALESCE(excluded.agent_version, machines.agent_version),
              reported_time_zone = excluded.reported_time_zone,
              last_seen_ms = excluded.last_seen_ms,
              last_seq = excluded.last_seq`,
          )
          .run(
            payload.machineId,
            payload.machineName,
            payload.platform ?? null,
            payload.agentVersion ?? null,
            payload.reportedTimeZone,
            nowMs,
            payload.seq,
          );

        const deleteUsage = this.db.prepare(
          `DELETE FROM usage_buckets
           WHERE machine_id = ? AND provider = ? AND bucket_ms >= ? AND bucket_ms < ?`,
        );
        const deleteActivity = this.db.prepare(
          `DELETE FROM activity_buckets
           WHERE machine_id = ? AND provider = ? AND bucket_ms >= ? AND bucket_ms < ?`,
        );
        const deleteToolHours = this.db.prepare(
          `DELETE FROM tool_hours
           WHERE machine_id = ? AND provider = ? AND bucket_ms >= ? AND bucket_ms < ?`,
        );
        const deleteSources = this.db.prepare(
          `DELETE FROM machine_sources WHERE machine_id = ? AND provider = ?`,
        );

        const providerSet = new Set<UsageProvider>(payload.providers);
        const incompleteProviders = new Set<UsageProvider>();
        for (const source of payload.sources) {
          if (hasIncompleteSource(source)) incompleteProviders.add(source.provider);
        }
        const writableProviders = new Set<UsageProvider>(
          [...providerSet].filter((provider) => !incompleteProviders.has(provider)),
        );

        if (payload.coverage.complete) {
          for (const provider of providerSet) {
            if (writableProviders.has(provider)) {
              deleteUsage.run(payload.machineId, provider, sinceMs, untilMs);
              deleteActivity.run(payload.machineId, provider, sinceMs, untilMs);
              deleteToolHours.run(payload.machineId, provider, sinceMs, untilMs);
            }
            // Replace active store/source metadata for reported providers so unmounted stores are cleaned (P1-3).
            deleteSources.run(payload.machineId, provider);
          }
        }

        if (!payload.coverage.complete && payload.coverage.relabel) {
          hoursKept = this.clearRelabelledHours(payload, writableProviders, sinceMs, untilMs);
        }
        const usage = this.writeUsageBuckets(payload, writableProviders, sinceMs, untilMs);
        usageBucketsReplaced = usage.written;
        const activity = this.writeActivityBuckets(payload, writableProviders, sinceMs, untilMs);
        activityBucketsReplaced = activity.written;

        if (payload.coverage.complete) {
          this.upsertSources(payload.machineId, payload.sources, nowMs);
        }
        if (payload.projects) {
          this.writeProjects(payload.machineId, payload.projects, payload.coverage.complete, nowMs);
        }
        if (payload.sessionHours) {
          this.writeSessionHours(payload, writableProviders, sinceMs, untilMs, usage.filledHours);
        }
        this.writeToolHours(payload, activity.filledHours);
        if (payload.agents) this.upsertAgents(payload.machineId, payload.agents, nowMs);
        if (payload.coverage.complete && payload.limits) {
          this.replaceLimits(payload.machineId, payload.limits, nowMs);
        }

        this.db.exec("COMMIT");
      }
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    let quotaSnapshotsRecorded = 0;
    let resetsDetected = 0;

    if (!stale) {
      for (const marker of payload.creditRedemptions) {
        this.quotaStore.recordCreditRedemption(marker);
      }
      if (payload.quotaSnapshots.length > 0) {
        const result = this.quotaStore.recordSnapshots(payload.quotaSnapshots);
        quotaSnapshotsRecorded = result.recorded;
        resetsDetected = result.resetsDetected;
      }
    }

    return {
      accepted: true,
      stale,
      machineId: payload.machineId,
      seq: payload.seq,
      lastSeq,
      usageBucketsReplaced,
      activityBucketsReplaced,
      quotaSnapshotsRecorded,
      resetsDetected,
      ...(hoursKept === undefined ? {} : { hoursKept }),
      hubSchemaVersion: HUB_SCHEMA_VERSION,
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  /** Empties the hours a relabelling upload may replace, for the bucket writes to fill; returns how many stay. */
  private clearRelabelledHours(
    payload: IngestPayload,
    writableProviders: ReadonlySet<UsageProvider>,
    sinceMs: number,
    untilMs: number,
  ): number {
    const range = [sinceMs, untilMs, payload.machineId] as const;
    const hourOf = (row: { readonly provider: string; readonly bucket_utc: string }) => `${row.provider}\0${row.bucket_utc}`;
    const usage = splitStoredHours(
      this.loadUsageRows(...range)
        .filter((r) => writableProviders.has(r.provider))
        .map((r) => ({
          hour: hourOf(r),
          of: `${r.model}\0${r.project}`,
          agent: r.agent,
          amounts: [
            Number(r.records),
            Number(r.uncached_input_tokens) +
              Number(r.cached_input_tokens) +
              Number(r.cache_creation_tokens) +
              Number(r.output_tokens),
          ],
        })),
      coalesceIngestUsageBuckets(payload.usageBuckets, writableProviders, sinceMs, untilMs).map((b) => ({
        hour: `${b.provider}\0${b.bucket}`,
        of: `${b.model}\0${b.project}`,
        agent: b.agent,
        amounts: [
          b.records,
          b.totals.uncachedInputTokens + b.totals.cachedInputTokens + b.totals.cacheCreationTokens + b.totals.outputTokens,
        ],
      })),
    );
    const activity = splitStoredHours(
      this.loadActivityRows(...range)
        .filter((r) => writableProviders.has(r.provider))
        .map((r) => ({
          hour: hourOf(r),
          of: `${r.project}\0${r.kind}\0${r.namespace}\0${r.name}`,
          agent: r.agent,
          amounts: [Number(r.calls)],
        })),
      coalesceIngestActivityBuckets(payload.activityBuckets, writableProviders, sinceMs, untilMs).map((a) => ({
        hour: `${a.provider}\0${a.bucket}`,
        of: `${a.project}\0${a.kind}\0${a.namespace}\0${a.name}`,
        agent: a.agent,
        amounts: [a.calls],
      })),
    );
    for (const [table, hours] of [
      ["usage_buckets", usage.replaceable],
      ["activity_buckets", activity.replaceable],
    ] as const) {
      const clear = this.db.prepare(`DELETE FROM ${table} WHERE machine_id = ? AND provider = ? AND bucket_utc = ?`);
      for (const hour of hours) clear.run(payload.machineId, ...(hour.split("\0") as [string, string]));
    }
    const clearTools = this.db.prepare(`DELETE FROM tool_hours WHERE machine_id = ? AND provider = ? AND bucket_ms = ?`);
    for (const hour of activity.replaceable) {
      const [provider, bucket] = hour.split("\0") as [string, string];
      clearTools.run(payload.machineId, provider, parseUtcHourBucketMs(bucket));
    }
    return new Set([...usage.kept, ...activity.kept]).size;
  }

  private writeUsageBuckets(
    payload: IngestPayload,
    writableProviders: ReadonlySet<UsageProvider>,
    sinceMs: number,
    untilMs: number,
  ): { readonly written: number; readonly filledHours: ReadonlySet<string> } {
    const upsertUsage = this.db.prepare(`
      INSERT INTO usage_buckets (
        machine_id, provider, bucket_utc, bucket_ms, model, project, agent,
        uncached_input_tokens, cached_input_tokens, cache_creation_tokens,
        output_tokens, reasoning_tokens, cost_usd,
        cost_input, cost_cache_read, cost_cache_write, cost_output,
        cache_savings_usd, records, unpriced_records, unpriced_tokens,
        priced_cached_input_tokens, fast_cost_usd, ultrafast_cost_usd, speed_premium_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id, provider, bucket_utc, model, project, agent) DO UPDATE SET
        bucket_ms = excluded.bucket_ms,
        uncached_input_tokens = excluded.uncached_input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_creation_tokens = excluded.cache_creation_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cost_usd = excluded.cost_usd,
        cost_input = excluded.cost_input,
        cost_cache_read = excluded.cost_cache_read,
        cost_cache_write = excluded.cost_cache_write,
        cost_output = excluded.cost_output,
        cache_savings_usd = excluded.cache_savings_usd,
        records = excluded.records,
        unpriced_records = excluded.unpriced_records,
        unpriced_tokens = excluded.unpriced_tokens,
        priced_cached_input_tokens = excluded.priced_cached_input_tokens,
        fast_cost_usd = excluded.fast_cost_usd,
        ultrafast_cost_usd = excluded.ultrafast_cost_usd,
        speed_premium_usd = excluded.speed_premium_usd
    `);
    const hasUsageHour = this.db.prepare(
      `SELECT 1 FROM usage_buckets WHERE machine_id = ? AND provider = ? AND bucket_utc = ? LIMIT 1`,
    );
    const enrichUsage = this.db.prepare(`
      UPDATE usage_buckets
      SET priced_cached_input_tokens = ?,
          fast_cost_usd = ?,
          ultrafast_cost_usd = ?,
          speed_premium_usd = ?
      WHERE machine_id = ? AND provider = ? AND bucket_utc = ?
        AND model = ? AND project = ? AND agent = ?
        AND records = ? AND cached_input_tokens = ?
    `);
    const existingHours = new Map<string, boolean>();
    const filledHours = new Set<string>();
    let written = 0;

    for (const b of coalesceIngestUsageBuckets(payload.usageBuckets, writableProviders, sinceMs, untilMs)) {
      const hourKey = `${b.provider}\0${b.bucket}`;
      if (!payload.coverage.complete) {
        let hadRows = existingHours.get(hourKey);
        if (hadRows === undefined) {
          hadRows = Boolean(hasUsageHour.get(payload.machineId, b.provider, b.bucket));
          existingHours.set(hourKey, hadRows);
        }
        if (hadRows) {
          const res = enrichUsage.run(
            b.pricedCachedInputTokens,
            b.fastCostUsd,
            b.ultrafastCostUsd,
            b.speedPremiumUsd,
            payload.machineId,
            b.provider,
            b.bucket,
            b.model,
            b.project,
            b.agent,
            b.records,
            b.totals.cachedInputTokens,
          );
          written += Number(res.changes);
          continue;
        }
      }

      upsertUsage.run(
        payload.machineId,
        b.provider,
        b.bucket,
        b.bucketMs,
        b.model,
        b.project,
        b.agent,
        b.totals.uncachedInputTokens,
        b.totals.cachedInputTokens,
        b.totals.cacheCreationTokens,
        b.totals.outputTokens,
        b.totals.reasoningTokens,
        b.costUsd,
        b.categoryCostUsd.input,
        b.categoryCostUsd.cacheRead,
        b.categoryCostUsd.cacheWrite,
        b.categoryCostUsd.output,
        b.cacheSavingsUsd,
        b.records,
        b.unpricedRecords,
        b.unpricedTokens,
        b.pricedCachedInputTokens,
        b.fastCostUsd,
        b.ultrafastCostUsd,
        b.speedPremiumUsd,
      );
      filledHours.add(hourKey);
      written += 1;
    }
    return { written, filledHours };
  }

  private writeActivityBuckets(
    payload: IngestPayload,
    writableProviders: ReadonlySet<UsageProvider>,
    sinceMs: number,
    untilMs: number,
  ): { readonly written: number; readonly filledHours: ReadonlySet<string> } {
    const upsertActivity = this.db.prepare(`
      INSERT INTO activity_buckets (
        machine_id, provider, bucket_utc, bucket_ms, project, agent,
        kind, namespace, name, calls, errors, duration_ms,
        duration_count, est_input_tokens, est_output_tokens, has_sessions
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id, provider, bucket_utc, project, agent, kind, namespace, name) DO UPDATE SET
        bucket_ms = excluded.bucket_ms,
        calls = excluded.calls,
        errors = excluded.errors,
        duration_ms = excluded.duration_ms,
        duration_count = excluded.duration_count,
        est_input_tokens = excluded.est_input_tokens,
        est_output_tokens = excluded.est_output_tokens,
        has_sessions = excluded.has_sessions
    `);
    const hasActivityHour = this.db.prepare(
      `SELECT 1 FROM activity_buckets WHERE machine_id = ? AND provider = ? AND bucket_utc = ? LIMIT 1`,
    );
    const enrichActivity = this.db.prepare(`
      UPDATE activity_buckets
      SET duration_count = ?,
          est_input_tokens = ?,
          est_output_tokens = ?
      WHERE machine_id = ? AND provider = ? AND bucket_utc = ?
        AND project = ? AND agent = ? AND kind = ? AND namespace = ? AND name = ?
        AND calls = ? AND errors = ?
    `);
    const existingHours = new Map<string, boolean>();
    const filledHours = new Set<string>();
    let written = 0;

    for (const a of coalesceIngestActivityBuckets(payload.activityBuckets, writableProviders, sinceMs, untilMs)) {
      const hourKey = `${a.provider}\0${a.bucket}`;
      if (!payload.coverage.complete) {
        let hadRows = existingHours.get(hourKey);
        if (hadRows === undefined) {
          hadRows = Boolean(hasActivityHour.get(payload.machineId, a.provider, a.bucket));
          existingHours.set(hourKey, hadRows);
        }
        if (hadRows) {
          const res = enrichActivity.run(
            a.durationCount,
            a.estInputTokens,
            a.estOutputTokens,
            payload.machineId,
            a.provider,
            a.bucket,
            a.project,
            a.agent,
            a.kind,
            a.namespace,
            a.name,
            a.calls,
            a.errors,
          );
          written += Number(res.changes);
          continue;
        }
      }

      upsertActivity.run(
        payload.machineId,
        a.provider,
        a.bucket,
        a.bucketMs,
        a.project,
        a.agent,
        a.kind,
        a.namespace,
        a.name,
        a.calls,
        a.errors,
        a.durationMs,
        a.durationCount,
        a.estInputTokens,
        a.estOutputTokens,
        payload.toolHours ? 1 : 0,
      );
      filledHours.add(hourKey);
      written += 1;
    }
    return { written, filledHours };
  }

  private upsertSources(
    machineId: string,
    sources: IngestPayload["sources"],
    nowMs: number,
  ): void {
    const upsertSource = this.db.prepare(`
      INSERT INTO machine_sources (
        machine_id, provider, source_id, store_id, account_id,
        status, sessions, scanned_files, message, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id, provider, source_id) DO UPDATE SET
        store_id = excluded.store_id,
        account_id = excluded.account_id,
        status = excluded.status,
        sessions = excluded.sessions,
        scanned_files = excluded.scanned_files,
        message = excluded.message,
        updated_at_ms = excluded.updated_at_ms
    `);
    for (const s of sources) {
      upsertSource.run(
        machineId,
        s.provider,
        s.sourceId,
        s.storeId ?? null,
        s.accountId ?? null,
        s.status,
        s.sessions,
        s.scannedFiles,
        s.message ?? null,
        nowMs,
      );
    }
  }

  private writeProjects(
    machineId: string,
    projects: NonNullable<IngestPayload["projects"]>,
    complete: boolean,
    nowMs: number,
  ): void {
    const stmt = complete
      ? this.db.prepare(`
          INSERT INTO machine_projects (
            machine_id, project_key, name, root, remote, sessions, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(machine_id, project_key) DO UPDATE SET
            name = excluded.name,
            root = COALESCE(excluded.root, machine_projects.root),
            remote = COALESCE(excluded.remote, machine_projects.remote),
            sessions = excluded.sessions,
            updated_at_ms = excluded.updated_at_ms
        `)
      : this.db.prepare(`
          INSERT OR IGNORE INTO machine_projects (
            machine_id, project_key, name, root, remote, sessions, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
    const mergedProjects = new Map<
      string,
      { name: string; root: string | null; remote: string | null; sessions: number }
    >();
    for (const [key, proj] of Object.entries(projects)) {
      const cleanKey = sanitizeProjectKey(key);
      const cleanRemote = sanitizeRemoteUrl(proj.remote ?? null);
      const prev = mergedProjects.get(cleanKey);
      if (!prev) {
        mergedProjects.set(cleanKey, {
          name: proj.name,
          root: proj.root ?? null,
          remote: cleanRemote,
          sessions: proj.sessions ?? 0,
        });
      } else {
        prev.name = prev.name || proj.name;
        prev.root = prev.root ?? proj.root ?? null;
        prev.remote = prev.remote ?? cleanRemote;
        prev.sessions += proj.sessions ?? 0;
      }
    }
    for (const [cleanKey, proj] of mergedProjects) {
      stmt.run(
        machineId,
        cleanKey,
        proj.name,
        proj.root,
        proj.remote,
        proj.sessions,
        nowMs,
      );
    }
  }

  /** Coordinates distributed quota polling across machines per `(provider, accountKey)` (P1-4). */
  acquireLease(req: ParsedLeaseRequest, nowMs: number = Date.now()): LeaseResponse {
    const accountKey = req.accountKey.trim().toLowerCase();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          `SELECT holder_machine_id, expires_at_ms
           FROM poll_leases
           WHERE provider = ? AND account_key = ?`,
        )
        .get(req.provider, accountKey) as
        | { holder_machine_id: string; expires_at_ms: number }
        | undefined;

      if (
        !existing ||
        Number(existing.expires_at_ms) <= nowMs ||
        existing.holder_machine_id === req.machineId
      ) {
        const expiresAtMs = nowMs + req.ttlSeconds * 1000;
        this.db
          .prepare(
            `INSERT INTO poll_leases (provider, account_key, holder_machine_id, expires_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(provider, account_key) DO UPDATE SET
               holder_machine_id = excluded.holder_machine_id,
               expires_at_ms = excluded.expires_at_ms,
               updated_at_ms = excluded.updated_at_ms`,
          )
          .run(req.provider, accountKey, req.machineId, expiresAtMs, nowMs);
        this.db.exec("COMMIT");
        return {
          granted: true,
          holderMachineId: req.machineId,
          expiresAtMs,
          retryAfterSeconds: 0,
        };
      }

      const expiresAtMs = Number(existing.expires_at_ms);
      this.db.exec("COMMIT");
      return {
        granted: false,
        holderMachineId: existing.holder_machine_id,
        expiresAtMs,
        retryAfterSeconds: Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000)),
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private writeSessionHours(
    payload: IngestPayload,
    providers: ReadonlySet<UsageProvider>,
    sinceMs: number,
    untilMs: number,
    filledHours: ReadonlySet<string>,
  ): void {
    if (payload.coverage.complete) {
      const clear = this.db.prepare(
        `DELETE FROM session_hours WHERE machine_id = ? AND provider = ? AND bucket_ms >= ? AND bucket_ms < ?`,
      );
      for (const provider of providers) clear.run(payload.machineId, provider, sinceMs, untilMs);
    }
    const insertOr = (conflict: "REPLACE" | "IGNORE") =>
      this.db.prepare(`
        INSERT OR ${conflict} INTO session_hours (
          machine_id, provider, bucket_ms, session, attributed, project, agent, inherited, tokens, first_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    const replace = insertOr("REPLACE");
    const addMissing = insertOr("IGNORE");
    for (const entry of payload.sessionHours ?? []) {
      if (!providers.has(entry.provider)) continue;
      const { attribution } = entry;
      for (const [i, hour] of entry.hours.entries()) {
        const bucketMs = parseUtcHourBucketMs(hour);
        if (bucketMs < sinceMs || bucketMs >= untilMs) continue;
        // Amounts must describe the stored usage, so an hour that kept its rows takes none from this upload.
        const isFilled = payload.coverage.complete || filledHours.has(`${entry.provider}\0${hour}`);
        (isFilled ? replace : addMissing).run(
          payload.machineId,
          entry.provider,
          bucketMs,
          entry.session,
          attribution ? 1 : 0,
          attribution?.project ? sanitizeProjectKey(attribution.project) : null,
          attribution?.agent ?? null,
          attribution?.inherited ? 1 : 0,
          isFilled ? (entry.tokens?.[i] ?? null) : null,
          isFilled ? (entry.firstAtMs?.[i] ?? null) : null,
        );
      }
    }
  }

  /** Names the sessions behind stored calls, so only an hour this upload filled takes any. */
  private writeToolHours(payload: IngestPayload, filledHours: ReadonlySet<string>): void {
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO tool_hours (
        machine_id, provider, bucket_ms, session, attributed, project, agent, inherited, calls, results, first_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const { provider, session, hours, calls, results, firstAtMs, attribution } of payload.toolHours ?? []) {
      for (const [i, hour] of hours.entries()) {
        if (!filledHours.has(`${provider}\0${hour}`)) continue;
        insert.run(
          payload.machineId,
          provider,
          parseUtcHourBucketMs(hour),
          session,
          attribution ? 1 : 0,
          attribution?.project ? sanitizeProjectKey(attribution.project) : null,
          attribution?.agent ?? null,
          attribution?.inherited ? 1 : 0,
          calls[i]!,
          results[i]!,
          firstAtMs[i]!,
        );
      }
    }
  }

  private upsertAgents(machineId: string, agents: NonNullable<IngestPayload["agents"]>, nowMs: number): void {
    const upsert = this.db.prepare(`
      INSERT INTO machine_agents (
        machine_id, agent_id, title, provider, project, workspace, parent_id, archived, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id, agent_id) DO UPDATE SET
        title = excluded.title,
        provider = excluded.provider,
        project = excluded.project,
        workspace = excluded.workspace,
        parent_id = excluded.parent_id,
        archived = excluded.archived,
        updated_at_ms = excluded.updated_at_ms
    `);
    for (const [id, agent] of Object.entries(agents)) {
      upsert.run(
        machineId,
        id,
        agent.title,
        agent.provider,
        agent.project ? sanitizeProjectKey(agent.project) : null,
        agent.workspace,
        agent.parentId,
        agent.archived ? 1 : 0,
        nowMs,
      );
    }
  }

  /** A machine's reading replaces its previous one, so an account it no longer reports drops out. */
  private replaceLimits(machineId: string, readings: readonly LimitsReading[], nowMs: number): void {
    this.db.prepare(`DELETE FROM machine_limits WHERE machine_id = ?`).run(machineId);
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO machine_limits (machine_id, reading_id, fetched_at_ms, reading_json)
      VALUES (?, ?, ?, ?)
    `);
    for (const reading of readings) {
      const fetchedMs = reading.fetchedAt ? Date.parse(reading.fetchedAt) : nowMs;
      insert.run(machineId, reading.id, fetchedMs, JSON.stringify(reading));
    }
  }

  /** Each account once, from the machine whose reading is newest. */
  queryLimits(nowMs: number = Date.now()): LimitsPayload {
    const rows = this.db
      .prepare(`SELECT reading_id, fetched_at_ms, reading_json FROM machine_limits ORDER BY fetched_at_ms DESC`)
      .all() as unknown as Array<{ reading_id: string; fetched_at_ms: number; reading_json: string }>;
    const newest = new Map<string, LimitsReading>();
    for (const row of rows) {
      if (!newest.has(row.reading_id)) newest.set(row.reading_id, JSON.parse(row.reading_json) as LimitsReading);
    }
    return {
      providers: [...newest.values()].sort((a, b) => a.id.localeCompare(b.id)),
      now: new Date(nowMs).toISOString(),
    };
  }

  /** Null for a machine whose agent never sent session hours; its counts stay as last reported. */
  private windowSessions(machineId: string, sinceMs: number, untilMs: number): WindowSessions | null {
    const sent = this.db.prepare(`SELECT 1 FROM session_hours WHERE machine_id = ? LIMIT 1`).get(machineId);
    if (!sent) return null;
    const range = `machine_id = ? AND bucket_ms >= ? AND bucket_ms < ?`;
    const args = [machineId, sinceMs, untilMs] as const;
    const counts = (sql: string) =>
      new Map(
        (this.db.prepare(sql).all(...args) as unknown as Array<{ key: string; n: number }>).map((r) => [
          r.key,
          Number(r.n),
        ]),
      );
    const agentRows = this.db
      .prepare(
        `SELECT agent AS key, COUNT(DISTINCT session) AS n,
                COUNT(DISTINCT CASE WHEN inherited = 1 THEN session END) AS children
         FROM session_hours WHERE ${range} AND agent IS NOT NULL GROUP BY agent`,
      )
      .all(...args) as unknown as Array<{ key: string; n: number; children: number }>;
    const outside = this.db
      .prepare(
        `SELECT COUNT(DISTINCT session) AS n FROM session_hours
         WHERE ${range} AND attributed = 1 AND (agent IS NULL OR agent LIKE 'source:%')`,
      )
      .get(...args) as { n: number };
    const projectSessionRows = this.db
      .prepare(
        `SELECT DISTINCT project, session FROM session_hours
         WHERE ${range} AND project IS NOT NULL`,
      )
      .all(...args) as unknown as Array<{ project: string; session: string }>;
    const projectSessions = new Map<string, Set<string>>();
    for (const r of projectSessionRows) {
      const cleanKey = sanitizeProjectKey(r.project);
      let set = projectSessions.get(cleanKey);
      if (!set) {
        set = new Set<string>();
        projectSessions.set(cleanKey, set);
      }
      set.add(r.session);
    }
    return {
      byProvider: counts(
        `SELECT provider AS key, COUNT(DISTINCT session) AS n FROM session_hours WHERE ${range} GROUP BY provider`,
      ),
      byProject: new Map([...projectSessions.entries()].map(([k, set]) => [k, set.size])),
      byAgent: new Map(
        agentRows.map((r) => [r.key, { sessions: Number(r.n), childSessions: Number(r.children) }]),
      ),
      outside: Number(outside.n),
    };
  }

  /** The window's sessions per bucket; amounts are left out of a session with an hour that has none stored. */
  private loadSessionPresence(query: MachineUsageQuery, sinceMs: number, untilMs: number): SessionPresence[] {
    return this.loadSessionBuckets("session_hours", "tokens", "0", query, sinceMs, untilMs).map(
      ({ session, buckets, isKnown }) => ({
        ...session,
        buckets: [...buckets.keys()],
        ...(isKnown
          ? {
              tokens: [...buckets.values()].map((b) => b.amount),
              firstAtMs: [...buckets.values()].map((b) => b.firstAtMs),
            }
          : {}),
      }),
    );
  }

  /** Null when the window has calls whose sessions were never sent: a partial list would pass for a full one. */
  private loadToolPresence(query: MachineUsageQuery, sinceMs: number, untilMs: number): ToolPresence[] | null {
    const unnamed = this.db
      .prepare(
        `SELECT 1 FROM activity_buckets
         WHERE machine_id = ? AND bucket_ms >= ? AND bucket_ms < ? AND has_sessions = 0 LIMIT 1`,
      )
      .get(query.machineId, sinceMs, untilMs);
    if (unnamed) return null;
    return this.loadSessionBuckets("tool_hours", "calls", "results", query, sinceMs, untilMs).map(
      ({ session, buckets }) => ({
        ...session,
        buckets: [...buckets.keys()],
        calls: [...buckets.values()].map((b) => b.amount),
        results: [...buckets.values()].map((b) => b.results),
        firstAtMs: [...buckets.values()].map((b) => b.firstAtMs),
      }),
    );
  }

  private loadSessionBuckets(
    table: "session_hours" | "tool_hours",
    amount: "tokens" | "calls",
    results: "results" | "0",
    query: MachineUsageQuery,
    sinceMs: number,
    untilMs: number,
  ) {
    const rows = this.db
      .prepare(
        `SELECT provider, session, bucket_ms, attributed, project, agent, inherited,
                ${amount} AS amount, ${results} AS results, first_at_ms
         FROM ${table} WHERE machine_id = ? AND bucket_ms >= ? AND bucket_ms < ? ORDER BY bucket_ms`,
      )
      .iterate(query.machineId, sinceMs, untilMs) as unknown as Iterable<{
      provider: UsageProvider;
      session: string;
      bucket_ms: number;
      attributed: number;
      project: string | null;
      agent: string | null;
      inherited: number;
      amount: number | null;
      results: number;
      first_at_ms: number | null;
    }>;
    const sessions = new Map<
      string,
      {
        readonly session: Pick<SessionPresence, "provider" | "sessionId" | "attribution">;
        readonly buckets: Map<string, { amount: number; results: number; firstAtMs: number }>;
        isKnown: boolean;
      }
    >();
    const bucketOf = new Map<number, string>();
    for (const row of rows) {
      const bucketMs = Number(row.bucket_ms);
      let bucket = bucketOf.get(bucketMs);
      if (bucket === undefined) {
        bucket = formatBucketInTimeZone(bucketMs, query.timeZone, query.resolution);
        bucketOf.set(bucketMs, bucket);
      }
      const attribution = row.attributed
        ? {
            project: row.project ? sanitizeProjectKey(row.project) : null,
            agent: row.agent && !isSourceAgent(row.agent) ? row.agent : null,
            inherited: Boolean(row.inherited),
          }
        : null;
      const key = JSON.stringify([row.provider, row.session, attribution]);
      let held = sessions.get(key);
      if (!held) {
        held = { session: { provider: row.provider, sessionId: row.session, attribution }, buckets: new Map(), isKnown: true };
        sessions.set(key, held);
      }
      if (row.amount === null || row.first_at_ms === null) held.isKnown = false;
      const inBucket = held.buckets.get(bucket) ?? { amount: 0, results: 0, firstAtMs: Infinity };
      inBucket.amount += Number(row.amount);
      inBucket.results += Number(row.results);
      inBucket.firstAtMs = Math.min(inBucket.firstAtMs, Number(row.first_at_ms));
      held.buckets.set(bucket, inBucket);
    }
    return [...sessions.values()];
  }

  private loadAgents(machineId: string, ids: ReadonlySet<string>): Map<string, Omit<UsageAgent, "sessions" | "childSessions">> {
    const rows = this.db
      .prepare(
        `SELECT agent_id, title, provider, project, workspace, parent_id, archived
         FROM machine_agents WHERE machine_id = ?`,
      )
      .all(machineId) as unknown as Array<{
      agent_id: string;
      title: string | null;
      provider: string;
      project: string | null;
      workspace: string | null;
      parent_id: string | null;
      archived: number;
    }>;
    return new Map(
      rows
        .filter((r) => ids.has(r.agent_id))
        .map((r) => [
          r.agent_id,
          {
            title: r.title,
            provider: r.provider,
            project: r.project ? sanitizeProjectKey(r.project) : null,
            workspace: r.workspace,
            parentId: r.parent_id,
            archived: Number(r.archived) === 1,
          },
        ]),
    );
  }

  prune(nowMs: number = Date.now()): { readonly usageDeleted: number; readonly activityDeleted: number } {
    const cutoffMs = nowMs - this.retentionDays * DAY_MS;
    this.db.prepare(`DELETE FROM session_hours WHERE bucket_ms < ?`).run(cutoffMs);
    this.db.prepare(`DELETE FROM tool_hours WHERE bucket_ms < ?`).run(cutoffMs);
    const u = this.db.prepare(`DELETE FROM usage_buckets WHERE bucket_ms < ?`).run(cutoffMs);
    const a = this.db.prepare(`DELETE FROM activity_buckets WHERE bucket_ms < ?`).run(cutoffMs);
    this.db.prepare(`DELETE FROM poll_leases WHERE expires_at_ms < ?`).run(nowMs - HOUR_MS);
    this.quotaStore.prune(nowMs);
    return {
      usageDeleted: Number(u.changes),
      activityDeleted: Number(a.changes),
    };
  }

  queryQuotaHistory(query: QuotaHistoryInput, nowMs: number = Date.now()): QuotaHistoryOutput {
    return this.quotaStore.queryHistory({
      nowMs,
      days: query.days,
      bucketHours: query.bucketHours,
      bucketMinutes: query.bucketMinutes,
      provider: query.provider,
    });
  }

  listMachines(nowMs: number = Date.now()): MachineSummary[] {
    const machineRows = this.db
      .prepare(
        `SELECT machine_id, machine_name, platform, agent_version, reported_time_zone, last_seen_ms, last_seq
         FROM machines
         ORDER BY last_seen_ms DESC, machine_id ASC`,
      )
      .all() as unknown as Array<{
      machine_id: string;
      machine_name: string;
      platform: string | null;
      agent_version: string | null;
      reported_time_zone: string | null;
      last_seen_ms: number;
      last_seq: number;
    }>;

    const providerRows = this.db
      .prepare(
        `SELECT DISTINCT machine_id, provider FROM machine_sources
         UNION
         SELECT DISTINCT machine_id, provider FROM usage_buckets`,
      )
      .all() as unknown as Array<{ machine_id: string; provider: UsageProvider }>;

    const byMachine = new Map<string, UsageProvider[]>();
    for (const r of providerRows) {
      const list = byMachine.get(r.machine_id) ?? [];
      if (!list.includes(r.provider)) list.push(r.provider);
      byMachine.set(r.machine_id, list);
    }

    return machineRows.map((m) => ({
      machineId: m.machine_id,
      machineName: m.machine_name,
      platform: m.platform,
      agentVersion: m.agent_version,
      reportedTimeZone: m.reported_time_zone,
      lastSeenAt: new Date(Number(m.last_seen_ms)).toISOString(),
      lastSeq: Number(m.last_seq),
      online: nowMs - Number(m.last_seen_ms) <= this.machineOnlineWindowMs,
      providers: (byMachine.get(m.machine_id) ?? []).sort(),
    }));
  }

  /** Usage and activity several machines report for the same sessions, for rows in [sinceMs, untilMs). */
  private findDuplicateRows(
    usage: readonly RawUsageRow[],
    activity: readonly RawActivityRow[],
    sinceMs: number,
    untilMs: number,
  ): Duplicates {
    const sessionHours = this.db
      .prepare(
        `SELECT machine_id, provider, bucket_ms, session, project, agent FROM session_hours
         WHERE bucket_ms >= ? AND bucket_ms < ?`,
      )
      .all(sinceMs - HOUR_MS, untilMs + HOUR_MS) as unknown as SessionHourRow[];
    return findDuplicates({ usage, activity, sessionHours, sources: this.loadSources() });
  }

  /**
   * Sessions of all machines together. A session several machines report counts once; a machine that
   * never sent session hours adds the counts it last reported.
   */
  private countSessionsOnce(
    sources: readonly ProviderSource[],
    projects: Readonly<Record<string, UsageProject>>,
    rawSources: readonly RawSourceRow[],
    rawProjects: readonly RawProjectRow[],
    sinceMs: number,
    untilMs: number,
  ): { readonly sources: ProviderSource[]; readonly projects: Record<string, UsageProject> } {
    const sent = new Set(
      (this.db.prepare(`SELECT DISTINCT machine_id FROM session_hours`).all() as unknown as Array<{ machine_id: string }>).map(
        (r) => r.machine_id,
      ),
    );
    if (sent.size === 0) return { sources: [...sources], projects: { ...projects } };
    const distinct = (column: "provider" | "project") =>
      new Map(
        (
          this.db
            .prepare(
              `SELECT ${column} AS key, COUNT(DISTINCT session) AS n FROM session_hours
               WHERE bucket_ms >= ? AND bucket_ms < ? AND ${column} IS NOT NULL GROUP BY ${column}`,
            )
            .all(sinceMs, untilMs) as unknown as Array<{ key: string; n: number }>
        ).map((r) => [r.key, Number(r.n)]),
      );
    const byProvider = distinct("provider");
    for (const s of rawSources) {
      if (!sent.has(s.machine_id)) byProvider.set(s.provider, (byProvider.get(s.provider) ?? 0) + Number(s.sessions));
    }
    const byProject = distinct("project");
    for (const p of rawProjects) {
      if (!sent.has(p.machine_id)) byProject.set(p.project_key, (byProject.get(p.project_key) ?? 0) + Number(p.sessions));
    }
    return {
      sources: sources.map((s) => ({ ...s, sessions: byProvider.get(s.provider) ?? 0 })),
      projects: Object.fromEntries(
        Object.entries(projects).map(([key, p]) => [key, { ...p, sessions: byProject.get(key) ?? 0 }]),
      ),
    };
  }

  private loadUsageRows(sinceMs: number, untilMs: number, machineId?: string, provider?: UsageProvider): RawUsageRow[] {
    const clauses = ["bucket_ms >= ?", "bucket_ms < ?"];
    const params: Array<string | number> = [sinceMs, untilMs];
    if (machineId) {
      clauses.push("machine_id = ?");
      params.push(machineId);
    }
    if (provider) {
      clauses.push("provider = ?");
      params.push(provider);
    }
    return this.db
      .prepare(
        `SELECT machine_id, provider, bucket_utc, bucket_ms, model, project, agent,
                uncached_input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, cost_usd,
                cost_input, cost_cache_read, cost_cache_write, cost_output,
                cache_savings_usd, records, unpriced_records, unpriced_tokens,
                priced_cached_input_tokens, fast_cost_usd, ultrafast_cost_usd, speed_premium_usd
         FROM usage_buckets
         WHERE ${clauses.join(" AND ")}`,
      )
      .all(...params) as unknown as RawUsageRow[];
  }

  private loadActivityRows(
    sinceMs: number,
    untilMs: number,
    machineId?: string,
    provider?: UsageProvider,
  ): RawActivityRow[] {
    const clauses = ["bucket_ms >= ?", "bucket_ms < ?"];
    const params: Array<string | number> = [sinceMs, untilMs];
    if (machineId) {
      clauses.push("machine_id = ?");
      params.push(machineId);
    }
    if (provider) {
      clauses.push("provider = ?");
      params.push(provider);
    }
    return this.db
      .prepare(
        `SELECT machine_id, provider, bucket_utc, bucket_ms, project, agent,
                kind, namespace, name, calls, errors, duration_ms,
                duration_count, est_input_tokens, est_output_tokens
         FROM activity_buckets
         WHERE ${clauses.join(" AND ")}`,
      )
      .all(...params) as unknown as RawActivityRow[];
  }

  private aggregateUsageBuckets(
    usageRows: readonly RawUsageRow[],
    timeZone: string,
    resolution: UsageResolution,
  ): UsageBucket[] {
    const usageMap = new Map<string, UsageBucket>();
    for (const r of usageRows) {
      const localBucket = formatBucketInTimeZone(Number(r.bucket_ms), timeZone, resolution);
      const project = r.project ? sanitizeProjectKey(r.project) : "";
      const agent = isSourceAgent(r.agent) ? "" : r.agent;
      const key = `${localBucket}\0${r.provider}\0${r.model}\0${project}\0${agent}`;
      const existing = usageMap.get(key);
      const rowPriced =
        r.priced_cached_input_tokens === null || r.priced_cached_input_tokens === undefined
          ? undefined
          : Number(r.priced_cached_input_tokens);
      const fastCost = Number(r.fast_cost_usd);
      const ultrafastCost = Number(r.ultrafast_cost_usd);
      const speedPremium = Number(r.speed_premium_usd);
      if (!existing) {
        usageMap.set(key, {
          bucket: localBucket,
          provider: r.provider,
          model: r.model,
          ...(project ? { project } : {}),
          ...(agent ? { agent } : {}),
          totals: {
            uncachedInputTokens: Number(r.uncached_input_tokens),
            cachedInputTokens: Number(r.cached_input_tokens),
            cacheCreationTokens: Number(r.cache_creation_tokens),
            outputTokens: Number(r.output_tokens),
            reasoningTokens: Number(r.reasoning_tokens),
          },
          costUsd: Number(r.cost_usd),
          categoryCostUsd: {
            input: Number(r.cost_input),
            cacheRead: Number(r.cost_cache_read),
            cacheWrite: Number(r.cost_cache_write),
            output: Number(r.cost_output),
          },
          cacheSavingsUsd: Number(r.cache_savings_usd),
          records: Number(r.records),
          unpricedRecords: Number(r.unpriced_records),
          unpricedTokens: Number(r.unpriced_tokens),
          ...(rowPriced !== undefined ? { pricedCachedInputTokens: rowPriced } : {}),
          ...(fastCost > 0 ? { fastCostUsd: fastCost } : {}),
          ...(ultrafastCost > 0 ? { ultrafastCostUsd: ultrafastCost } : {}),
          ...(speedPremium !== 0 ? { speedPremiumUsd: speedPremium } : {}),
        });
      } else {
        // Sync: paseo-token-tally/client/aggregate.ts:105-119 — read prior cachedInputTokens before accumulating.
        if (existing.pricedCachedInputTokens !== undefined || rowPriced !== undefined) {
          const priorPriced = existing.pricedCachedInputTokens ?? existing.totals.cachedInputTokens;
          existing.pricedCachedInputTokens = priorPriced + (rowPriced ?? Number(r.cached_input_tokens));
        }
        existing.totals.uncachedInputTokens += Number(r.uncached_input_tokens);
        existing.totals.cachedInputTokens += Number(r.cached_input_tokens);
        existing.totals.cacheCreationTokens += Number(r.cache_creation_tokens);
        existing.totals.outputTokens += Number(r.output_tokens);
        existing.totals.reasoningTokens += Number(r.reasoning_tokens);
        existing.costUsd += Number(r.cost_usd);
        existing.categoryCostUsd.input += Number(r.cost_input);
        existing.categoryCostUsd.cacheRead += Number(r.cost_cache_read);
        existing.categoryCostUsd.cacheWrite += Number(r.cost_cache_write);
        existing.categoryCostUsd.output += Number(r.cost_output);
        existing.cacheSavingsUsd += Number(r.cache_savings_usd);
        existing.records += Number(r.records);
        existing.unpricedRecords += Number(r.unpriced_records);
        existing.unpricedTokens = (existing.unpricedTokens ?? 0) + Number(r.unpriced_tokens);
        if (fastCost > 0) existing.fastCostUsd = (existing.fastCostUsd ?? 0) + fastCost;
        if (ultrafastCost > 0) existing.ultrafastCostUsd = (existing.ultrafastCostUsd ?? 0) + ultrafastCost;
        if (speedPremium !== 0) {
          const nextPremium = (existing.speedPremiumUsd ?? 0) + speedPremium;
          if (Math.abs(nextPremium) < 1e-12) {
            delete existing.speedPremiumUsd;
          } else {
            existing.speedPremiumUsd = nextPremium;
          }
        }
      }
    }
    return [...usageMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  private aggregateActivityBuckets(
    activityRows: readonly RawActivityRow[],
    timeZone: string,
    resolution: UsageResolution,
  ): ActivityBucket[] {
    interface ActivityEntry {
      bucket: ActivityBucket;
      durationCountSum: number;
      hasExplicitDurationCount: boolean;
    }
    const activityMap = new Map<string, ActivityEntry>();
    for (const a of activityRows) {
      const localBucket = formatBucketInTimeZone(Number(a.bucket_ms), timeZone, resolution);
      const project = a.project ? sanitizeProjectKey(a.project) : "";
      const agent = isSourceAgent(a.agent) ? "" : a.agent;
      const key = `${localBucket}\0${a.provider}\0${project}\0${agent}\0${a.kind}\0${a.namespace}\0${a.name}`;
      const rowCalls = Number(a.calls);
      const rowErrors = Number(a.errors);
      const rowDurationMs = Number(a.duration_ms);
      const explicitDurationCount =
        a.duration_count === null || a.duration_count === undefined ? undefined : Number(a.duration_count);
      // Sync: paseo-token-tally/client/activity.ts:106 — legacy rows without durationCount fall back to calls when durationMs > 0.
      const rowDurationCount = explicitDurationCount ?? (rowDurationMs > 0 ? rowCalls : 0);
      const estInput = Number(a.est_input_tokens);
      const estOutput = Number(a.est_output_tokens);
      const entry = activityMap.get(key);
      if (!entry) {
        activityMap.set(key, {
          bucket: {
            bucket: localBucket,
            provider: a.provider,
            ...(project ? { project } : {}),
            ...(agent ? { agent } : {}),
            kind: a.kind,
            ...(a.namespace ? { namespace: a.namespace } : {}),
            name: a.name,
            calls: rowCalls,
            errors: rowErrors,
            ...(rowDurationMs > 0 ? { durationMs: rowDurationMs } : {}),
            ...(estInput > 0 ? { estInputTokens: estInput } : {}),
            ...(estOutput > 0 ? { estOutputTokens: estOutput } : {}),
          },
          durationCountSum: rowDurationCount,
          hasExplicitDurationCount: explicitDurationCount !== undefined,
        });
      } else {
        entry.bucket.calls += rowCalls;
        entry.bucket.errors += rowErrors;
        if (rowDurationMs > 0) entry.bucket.durationMs = (entry.bucket.durationMs ?? 0) + rowDurationMs;
        if (estInput > 0) entry.bucket.estInputTokens = (entry.bucket.estInputTokens ?? 0) + estInput;
        if (estOutput > 0) entry.bucket.estOutputTokens = (entry.bucket.estOutputTokens ?? 0) + estOutput;
        entry.durationCountSum += rowDurationCount;
        if (explicitDurationCount !== undefined) entry.hasExplicitDurationCount = true;
      }
    }
    return [...activityMap.values()]
      .map(({ bucket, durationCountSum, hasExplicitDurationCount }) =>
        hasExplicitDurationCount || ((bucket.durationMs ?? 0) > 0 && durationCountSum !== bucket.calls)
          ? { ...bucket, durationCount: durationCountSum }
          : bucket,
      )
      .sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  private aggregateSources(sources: readonly RawSourceRow[]): ProviderSource[] {
    const sourceByProvider = new Map<UsageProvider, ProviderSource>();
    for (const s of sources) {
      const prev = sourceByProvider.get(s.provider);
      if (!prev) {
        sourceByProvider.set(s.provider, {
          provider: s.provider,
          status: s.status,
          sessions: Number(s.sessions),
          scannedFiles: Number(s.scanned_files),
          message: s.message,
          ...(s.store_id ? { storeId: s.store_id } : {}),
        });
      } else {
        prev.sessions += Number(s.sessions);
        prev.scannedFiles += Number(s.scanned_files);
        if (s.status === "ok") prev.status = "ok";
      }
    }
    return [...sourceByProvider.values()];
  }

  private buildUsageSummary(
    usageRows: readonly RawUsageRow[],
    activityRows: readonly RawActivityRow[],
    sources: readonly RawSourceRow[],
    projects: Readonly<Record<string, UsageProject>>,
    timeZone: string,
    resolution: UsageResolution,
    nowMs: number,
  ): UsageSummary {
    const buckets = this.aggregateUsageBuckets(usageRows, timeZone, resolution);
    const activityBuckets = this.aggregateActivityBuckets(activityRows, timeZone, resolution);

    return {
      readAt: new Date(nowMs).toISOString(),
      resolution,
      timeZone,
      buckets,
      activityBuckets,
      projects: { ...projects },
      sources: this.aggregateSources(sources),
      pricing: {
        status: "cached",
        fetchedAt: new Date(nowMs).toISOString(),
        knownModels: new Set(buckets.map((b) => b.model)).size,
      },
      scanDurationMs: 0,
    };
  }

  private loadSources(machineId?: string): RawSourceRow[] {
    const where = machineId ? "WHERE machine_id = ?" : "";
    return this.db
      .prepare(
        `SELECT machine_id, provider, source_id, store_id, account_id, status, sessions, scanned_files, message, updated_at_ms
         FROM machine_sources ${where}`,
      )
      .all(...(machineId ? [machineId] : [])) as unknown as RawSourceRow[];
  }

  private loadProjects(machineId?: string): RawProjectRow[] {
    const where = machineId ? "WHERE machine_id = ?" : "";
    const rows = this.db
      .prepare(`SELECT machine_id, project_key, name, root, remote, sessions FROM machine_projects ${where}`)
      .all(...(machineId ? [machineId] : [])) as unknown as RawProjectRow[];
    const merged = new Map<string, RawProjectRow>();
    for (const row of rows) {
      const projectKey = sanitizeProjectKey(row.project_key);
      const remote = sanitizeRemoteUrl(row.remote);
      const mapKey = `${row.machine_id}\0${projectKey}`;
      const prev = merged.get(mapKey);
      if (!prev) {
        merged.set(mapKey, {
          ...row,
          project_key: projectKey,
          remote,
          sessions: Number(row.sessions),
        });
      } else {
        prev.name = prev.name || row.name;
        prev.root = prev.root ?? row.root;
        prev.remote = prev.remote ?? remote;
        prev.sessions = Number(prev.sessions) + Number(row.sessions);
      }
    }
    return [...merged.values()];
  }

  /** One machine's figures for the window the Usage screen asks for; null for an unknown machine. */
  queryMachineUsage(query: MachineUsageQuery, nowMs: number = Date.now()): SessionSummary | null {
    const known = this.db.prepare(`SELECT 1 FROM machines WHERE machine_id = ?`).get(query.machineId);
    if (!known) return null;
    const sinceMs = Date.parse(query.since);
    const untilMs = Date.parse(query.until);
    const projects: Record<string, UsageProject> = {};
    for (const p of this.loadProjects(query.machineId)) {
      projects[p.project_key] = { name: p.name, root: p.root, remote: p.remote, sessions: Number(p.sessions) };
    }
    const usageRows = this.loadUsageRows(sinceMs, untilMs, query.machineId);
    const summary = this.buildUsageSummary(
      usageRows,
      this.loadActivityRows(sinceMs, untilMs, query.machineId),
      this.loadSources(query.machineId),
      projects,
      query.timeZone,
      query.resolution,
      nowMs,
    );
    const sessions = this.windowSessions(query.machineId, sinceMs, untilMs);
    if (sessions === null) return summary;
    const agentIds = new Set([...usageRows.map((r) => r.agent).filter(Boolean), ...sessions.byAgent.keys()]);
    const agents: Record<string, UsageAgent> = {};
    for (const [id, agent] of this.loadAgents(query.machineId, agentIds)) {
      agents[id] = { ...agent, sessions: 0, childSessions: 0, ...sessions.byAgent.get(id) };
    }
    const toolPresence = query.sessionPresence ? this.loadToolPresence(query, sinceMs, untilMs) : null;
    return {
      ...summary,
      sources: summary.sources.map((s) => ({ ...s, sessions: sessions.byProvider.get(s.provider) ?? 0 })),
      projects: Object.fromEntries(
        Object.entries(summary.projects ?? {}).map(([key, p]) => [key, { ...p, sessions: sessions.byProject.get(key) ?? 0 }]),
      ),
      agents,
      outsideSessions: sessions.outside,
      ...(query.sessionPresence ? { sessionPresence: this.loadSessionPresence(query, sinceMs, untilMs) } : {}),
      ...(toolPresence ? { toolPresence } : {}),
    };
  }

  queryUsageOverview(query: UsageOverviewQuery, nowMs: number = Date.now()): UsageOverview {
    const sinceMs = Date.parse(query.since);
    const untilMs = Date.parse(query.until);
    const usage = this.loadUsageRows(sinceMs, untilMs, query.machineId);
    const duplicates = query.machineId ? null : this.findDuplicateRows(usage, [], sinceMs, untilMs);
    const buckets = new Map<string, UsageOverviewBucket>();
    for (const row of usage) {
      if (duplicates?.isDuplicate(row)) continue;
      const bucket = formatBucketInTimeZone(Number(row.bucket_ms), query.timeZone, query.resolution);
      const source = sourceOfAgent(row.agent);
      const key = `${bucket}\0${row.provider}\0${source}`;
      const held = buckets.get(key) ?? { bucket, provider: row.provider, source, costUsd: 0, tokens: 0 };
      held.costUsd += Number(row.cost_usd);
      held.tokens +=
        Number(row.uncached_input_tokens) +
        Number(row.cached_input_tokens) +
        Number(row.cache_creation_tokens) +
        Number(row.output_tokens);
      buckets.set(key, held);
    }
    return {
      readAt: new Date(nowMs).toISOString(),
      resolution: query.resolution,
      timeZone: query.timeZone,
      buckets: [...buckets.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
      dedupeNotes: duplicates?.notes ?? [],
    };
  }

  queryDashboard(query: ParsedDashboardQuery, nowMs: number = Date.now()): DashboardPayload {
    const { sinceMs, untilMs, resolution } = resolveRangeWindow(query.range, nowMs, query.tz);
    const machines = this.listMachines(nowMs);

    const rawUsage = this.loadUsageRows(sinceMs, untilMs, query.machineId, query.provider);
    const rawActivity = this.loadActivityRows(sinceMs, untilMs, query.machineId, query.provider);
    const rawSources = this.loadSources(query.machineId);
    const rawProjects = this.loadProjects(query.machineId);

    const mergedProjects: Record<string, UsageProject> = {};
    const projectsByMachine = new Map<string, Record<string, UsageProject>>();
    for (const p of rawProjects) {
      const mMap = projectsByMachine.get(p.machine_id) ?? {};
      mMap[p.project_key] = {
        name: p.name,
        root: p.root,
        remote: p.remote,
        sessions: Number(p.sessions),
      };
      projectsByMachine.set(p.machine_id, mMap);

      const prev = mergedProjects[p.project_key];
      if (!prev) {
        mergedProjects[p.project_key] = {
          name: p.name,
          root: p.root,
          remote: p.remote,
          sessions: Number(p.sessions),
        };
      } else {
        prev.sessions = (prev.sessions ?? 0) + Number(p.sessions);
      }
    }

    const duplicates = query.machineId ? null : this.findDuplicateRows(rawUsage, rawActivity, sinceMs, untilMs);
    const isCounted = (row: RawUsageRow | RawActivityRow) => !duplicates?.isDuplicate(row);
    const combined = this.buildUsageSummary(
      rawUsage.filter(isCounted),
      rawActivity.filter(isCounted),
      rawSources,
      mergedProjects,
      query.tz,
      resolution,
      nowMs,
    );

    const summary = query.machineId
      ? combined
      : {
          ...combined,
          ...this.countSessionsOnce(combined.sources, mergedProjects, rawSources, rawProjects, sinceMs, untilMs),
        };

    const perMachine: Record<string, UsageSummary> = {};
    for (const m of machines) {
      if (query.machineId && m.machineId !== query.machineId) continue;
      const mUsage = rawUsage.filter((r) => r.machine_id === m.machineId);
      const mActivity = rawActivity.filter((r) => r.machine_id === m.machineId);
      const mSources = rawSources.filter((s) => s.machine_id === m.machineId);
      perMachine[m.machineId] = this.buildUsageSummary(
        mUsage,
        mActivity,
        mSources,
        projectsByMachine.get(m.machineId) ?? {},
        query.tz,
        resolution,
        nowMs,
      );
    }

    const quotaHistory = this.quotaStore.queryHistory({
      nowMs,
      days: query.quotaDays,
      provider: query.provider,
    });

    return {
      generatedAt: new Date(nowMs).toISOString(),
      timeZone: query.tz,
      range: query.range,
      resolution,
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      machines,
      summary,
      perMachine,
      quotaHistory,
      dedupeNotes: duplicates?.notes ?? [],
    };
  }

  queryWidget(query: ParsedWidgetQuery, nowMs: number = Date.now()): WidgetPayload {
    const todayStartMs = startOfLocalDayMs(nowMs, query.tz);
    const last7dStartMs = shiftLocalDayStartMs(nowMs, query.tz, -6);
    const last14dStartMs = shiftLocalDayStartMs(nowMs, query.tz, -13);
    const last30dStartMs = shiftLocalDayStartMs(nowMs, query.tz, -29);
    const untilMs = Math.ceil(nowMs / HOUR_MS) * HOUR_MS;

    const allUsage = this.loadUsageRows(last30dStartMs, untilMs);
    const allActivity7d = this.loadActivityRows(last7dStartMs, untilMs);
    const { isDuplicate } = this.findDuplicateRows(allUsage, allActivity7d, last30dStartMs, untilMs);
    const rawUsage = allUsage.filter((r) => !isDuplicate(r));
    const rawActivity7d = allActivity7d.filter((r) => !isDuplicate(r));

    let today = emptyPeriodTotals();
    let last7d = emptyPeriodTotals();
    let last30d = emptyPeriodTotals();

    const dailyMap = new Map<string, WidgetDailyPoint>();
    for (let offset = -13; offset <= 0; offset += 1) {
      const dayMs = shiftLocalDayStartMs(nowMs, query.tz, offset);
      const dateStr = formatBucketInTimeZone(dayMs, query.tz, "day");
      dailyMap.set(dateStr, { date: dateStr, costUsd: 0, totalTokens: 0 });
    }

    const providerTotals = new Map<UsageProvider, { costUsd: number; totalTokens: number }>();

    for (const row of rawUsage) {
      const ms = Number(row.bucket_ms);
      last30d = addRowToPeriod(last30d, row);
      if (ms >= last7dStartMs) {
        last7d = addRowToPeriod(last7d, row);
        const p = providerTotals.get(row.provider) ?? { costUsd: 0, totalTokens: 0 };
        p.costUsd += Number(row.cost_usd);
        p.totalTokens += rowTotalTokens(row);
        providerTotals.set(row.provider, p);
      }
      if (ms >= todayStartMs) {
        today = addRowToPeriod(today, row);
      }
      if (ms >= last14dStartMs) {
        const dateStr = formatBucketInTimeZone(ms, query.tz, "day");
        const dayPoint = dailyMap.get(dateStr);
        if (dayPoint) {
          dayPoint.costUsd += Number(row.cost_usd);
          dayPoint.totalTokens += rowTotalTokens(row);
        }
      }
    }

    const total7dCost = last7d.costUsd;
    const total7dTokens = last7d.totalTokens;
    const topProviders: WidgetProviderShare[] = [...providerTotals.entries()]
      .map(([provider, stats]) => ({
        provider,
        costUsd: stats.costUsd,
        totalTokens: stats.totalTokens,
        sharePct:
          total7dCost > 0
            ? Math.min(100, Math.round((stats.costUsd / total7dCost) * 1000) / 10)
            : total7dTokens > 0
              ? Math.min(100, Math.round((stats.totalTokens / total7dTokens) * 1000) / 10)
              : 0,
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .slice(0, 6);

    const byKind = { tool: 0, mcp: 0, skill: 0, subagent: 0 };
    let totalCalls = 0;
    let totalErrors = 0;
    const itemMap = new Map<
      string,
      { kind: ActivityKind; namespace: string | null; name: string; calls: number; errors: number }
    >();

    for (const a of rawActivity7d) {
      const calls = Number(a.calls);
      const errors = Number(a.errors);
      byKind[a.kind] += calls;
      totalCalls += calls;
      totalErrors += errors;
      const key = `${a.kind}\0${a.namespace}\0${a.name}`;
      const existing = itemMap.get(key);
      if (!existing) {
        itemMap.set(key, {
          kind: a.kind,
          namespace: a.namespace || null,
          name: a.name,
          calls,
          errors,
        });
      } else {
        existing.calls += calls;
        existing.errors += errors;
      }
    }

    const topItems = [...itemMap.values()]
      .sort((a, b) => b.calls - a.calls)
      .slice(0, 8);

    const machines = this.listMachines(nowMs);
    const quotaHistory = this.quotaStore.queryHistory({
      nowMs,
      days: query.quotaDays,
    });

    return {
      generatedAt: new Date(nowMs).toISOString(),
      timeZone: query.tz,
      today,
      last7d,
      last30d,
      dailyTrend: [...dailyMap.values()],
      topProviders,
      activityLast7d: {
        totalCalls,
        totalErrors,
        byKind,
        topItems,
      },
      machinesOnline: machines.filter((m) => m.online).length,
      machinesTotal: machines.length,
      quotaSeries: filterSupersededGenericQuotaSeries(quotaHistory.series),
    };
  }
}
