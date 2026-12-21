import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CreditRedemptionInputSchema,
  QuotaSnapshotInput,
  type CreditRedemptionInput,
} from "@token-tally/protocol";

const DEFAULT_BATCH_LIMIT = 5000;
const GENERIC_CODEX_KEYS = new Set(["codex-passive", "codex-local"]);

export interface ReadPaseoQuotaHistoryOptions {
  readonly dbPath: string;
  readonly sinceMs: number;
  readonly codexAccountKey: string;
  readonly codexAccountLabel: string;
  readonly antigravityAccountEmail?: string | null;
  readonly batchLimit?: number;
}

export interface PaseoQuotaHistoryBatch {
  readonly snapshots: QuotaSnapshotInput[];
  readonly creditRedemptions: CreditRedemptionInput[];
  readonly nextWatermarkMs: number | null;
}

interface RawSnapshotRow {
  readonly provider: unknown;
  readonly account_key: unknown;
  readonly account_label: unknown;
  readonly plan_label: unknown;
  readonly window_id: unknown;
  readonly window_label: unknown;
  readonly duration_seconds: unknown;
  readonly captured_at_ms: unknown;
  readonly used_pct: unknown;
  readonly remaining_pct: unknown;
  readonly resets_at_ms: unknown;
  readonly source: unknown;
}

interface RawRedemptionRow {
  readonly provider: unknown;
  readonly account_key: unknown;
  readonly at_ms: unknown;
}

export function defaultPaseoQuotaHistoryDbPath(
  environment: NodeJS.ProcessEnv,
  home: string,
): string {
  const configured = environment["PASEO_HOME"]?.trim();
  const paseoRoot =
    configured && configured.length > 0 ? configured : NodePath.join(home, ".paseo");
  return NodePath.join(paseoRoot, "token-tally", "quota-history.sqlite");
}

function unifyGenericAccount(
  provider: unknown,
  accountKey: unknown,
  accountLabel: unknown,
  codexAccountKey: string,
  codexAccountLabel: string,
  antigravityAccountEmail: string | null,
): { accountKey: unknown; accountLabel: unknown } {
  if (typeof accountKey !== "string") return { accountKey, accountLabel };
  const normalized = accountKey.trim().toLowerCase();
  if (provider === "codex" && GENERIC_CODEX_KEYS.has(normalized)) {
    return { accountKey: codexAccountKey, accountLabel: codexAccountLabel };
  }
  if (provider === "antigravity" && antigravityAccountEmail && normalized === "antigravity") {
    return { accountKey: antigravityAccountEmail, accountLabel: antigravityAccountEmail };
  }
  return { accountKey, accountLabel };
}

function parseSnapshotRow(
  row: RawSnapshotRow,
  codexAccountKey: string,
  codexAccountLabel: string,
  antigravityAccountEmail: string | null,
): QuotaSnapshotInput | null {
  const account = unifyGenericAccount(
    row.provider,
    row.account_key,
    row.account_label,
    codexAccountKey,
    codexAccountLabel,
    antigravityAccountEmail,
  );
  const parsed = QuotaSnapshotInput.safeParse({
    provider: row.provider,
    accountKey: account.accountKey,
    accountLabel: typeof account.accountLabel === "string" ? account.accountLabel : null,
    planLabel: typeof row.plan_label === "string" ? row.plan_label : null,
    windowId: row.window_id,
    windowLabel: row.window_label,
    durationSeconds: typeof row.duration_seconds === "number" ? row.duration_seconds : null,
    capturedAtMs: row.captured_at_ms,
    usedPct: row.used_pct,
    remainingPct: row.remaining_pct,
    resetsAtMs: typeof row.resets_at_ms === "number" ? row.resets_at_ms : null,
    source: row.source,
  });
  return parsed.success ? parsed.data : null;
}

function readCreditRedemptions(
  db: DatabaseSync,
  sinceMs: number,
  untilMs: number | null,
  codexAccountKey: string,
  codexAccountLabel: string,
  antigravityAccountEmail: string | null,
  batchLimit: number,
): { redemptions: CreditRedemptionInput[]; maxAtMs: number | null } {
  try {
    const rows = (
      untilMs !== null
        ? db
            .prepare(
              `SELECT provider, account_key, at_ms
               FROM quota_credit_redemptions
               WHERE at_ms > ? AND at_ms <= ?
               ORDER BY at_ms ASC
               LIMIT ?`,
            )
            .all(sinceMs, untilMs, batchLimit)
        : db
            .prepare(
              `SELECT provider, account_key, at_ms
               FROM quota_credit_redemptions
               WHERE at_ms > ?
               ORDER BY at_ms ASC
               LIMIT ?`,
            )
            .all(sinceMs, batchLimit)
    ) as unknown as RawRedemptionRow[];

    const redemptions: CreditRedemptionInput[] = [];
    let maxAtMs: number | null = null;
    for (const row of rows) {
      const account = unifyGenericAccount(
        row.provider,
        row.account_key,
        null,
        codexAccountKey,
        codexAccountLabel,
        antigravityAccountEmail,
      );
      const parsed = CreditRedemptionInputSchema.safeParse({
        provider: row.provider,
        accountKey: account.accountKey,
        atMs: row.at_ms,
      });
      if (!parsed.success) continue;
      redemptions.push(parsed.data);
      if (maxAtMs === null || parsed.data.atMs > maxAtMs) {
        maxAtMs = parsed.data.atMs;
      }
    }
    return { redemptions, maxAtMs };
  } catch {
    return { redemptions: [], maxAtMs: null };
  }
}

const SNAPSHOT_SELECT = `SELECT provider, account_key, account_label, plan_label, window_id, window_label,
                duration_seconds, captured_at_ms, used_pct, remaining_pct, resets_at_ms, source
         FROM quota_snapshots`;

function maxCapturedAtMs(rows: readonly RawSnapshotRow[]): number | null {
  let maxMs: number | null = null;
  for (const row of rows) {
    if (typeof row.captured_at_ms === "number" && Number.isFinite(row.captured_at_ms)) {
      maxMs = maxMs === null ? row.captured_at_ms : Math.max(maxMs, row.captured_at_ms);
    }
  }
  return maxMs;
}

function readSnapshotPage(
  db: DatabaseSync,
  sinceMs: number,
  batchLimit: number,
): { rows: RawSnapshotRow[]; hasMore: boolean; watermarkMs: number | null } {
  const rawRows = db
    .prepare(`${SNAPSHOT_SELECT} WHERE captured_at_ms > ? ORDER BY captured_at_ms ASC LIMIT ?`)
    .all(sinceMs, batchLimit + 1) as unknown as RawSnapshotRow[];

  const hasMore = rawRows.length > batchLimit;
  const pageRows = hasMore ? rawRows.slice(0, batchLimit) : rawRows;
  const maxRowMs = maxCapturedAtMs(pageRows);
  const nextRowMs = hasMore ? rawRows[batchLimit]?.captured_at_ms : undefined;
  const splitBoundary = hasMore && maxRowMs !== null && nextRowMs === maxRowMs;

  if (splitBoundary && maxRowMs <= sinceMs + 1) {
    // All rows in this page share the first millisecond after sinceMs; flush the whole millisecond to guarantee progress.
    const rows = db
      .prepare(`${SNAPSHOT_SELECT} WHERE captured_at_ms = ?`)
      .all(maxRowMs) as unknown as RawSnapshotRow[];
    return { rows, hasMore: true, watermarkMs: maxRowMs };
  }

  // Step back 1 ms so rows sharing the boundary millisecond are fetched on the next tick.
  const watermarkMs = splitBoundary ? maxRowMs - 1 : maxRowMs;
  return { rows: pageRows, hasMore, watermarkMs };
}

export function readPaseoQuotaHistory(
  options: ReadPaseoQuotaHistoryOptions,
): PaseoQuotaHistoryBatch {
  const { dbPath, sinceMs, codexAccountKey, codexAccountLabel } = options;
  const antigravityAccountEmail = options.antigravityAccountEmail ?? null;
  const batchLimit = Math.max(1, options.batchLimit ?? DEFAULT_BATCH_LIMIT);
  if (!NodeFS.existsSync(dbPath)) {
    return { snapshots: [], creditRedemptions: [], nextWatermarkMs: null };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const page = readSnapshotPage(db, sinceMs, batchLimit);
    const snapshots: QuotaSnapshotInput[] = [];
    for (const row of page.rows) {
      const parsed = parseSnapshotRow(
        row,
        codexAccountKey,
        codexAccountLabel,
        antigravityAccountEmail,
      );
      if (parsed) snapshots.push(parsed);
    }

    const { redemptions, maxAtMs } = readCreditRedemptions(
      db,
      sinceMs,
      page.hasMore ? page.watermarkMs : null,
      codexAccountKey,
      codexAccountLabel,
      antigravityAccountEmail,
      batchLimit,
    );

    const nextWatermarkMs =
      page.watermarkMs === null
        ? maxAtMs
        : maxAtMs === null
          ? page.watermarkMs
          : Math.max(page.watermarkMs, maxAtMs);

    return { snapshots, creditRedemptions: redemptions, nextWatermarkMs };
  } catch {
    return { snapshots: [], creditRedemptions: [], nextWatermarkMs: null };
  } finally {
    db?.close();
  }
}
