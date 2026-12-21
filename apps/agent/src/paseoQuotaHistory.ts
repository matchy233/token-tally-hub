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

export interface QuotaHistoryCursor {
  readonly snapshotRowid: number;
  readonly redemptionRowid: number;
}

export interface ReadPaseoQuotaHistoryOptions {
  readonly dbPath: string;
  readonly afterSnapshotRowid: number;
  readonly afterRedemptionRowid: number;
  readonly minCapturedAtMs: number;
  readonly codexAccountKey: string;
  readonly codexAccountLabel: string;
  readonly antigravityAccountEmail?: string | null;
  readonly batchLimit?: number;
}

export interface PaseoQuotaHistoryBatch {
  readonly snapshots: QuotaSnapshotInput[];
  readonly creditRedemptions: CreditRedemptionInput[];
  readonly nextCursor: QuotaHistoryCursor | null;
}

interface RawSnapshotRow {
  readonly rowid: unknown;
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
  readonly rowid: unknown;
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

function readTableMaxRowid(
  db: DatabaseSync,
  table: "quota_snapshots" | "quota_credit_redemptions",
): number {
  const row = db
    .prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM ${table}`)
    .get() as { max_rowid?: unknown } | undefined;
  return typeof row?.max_rowid === "number" &&
    Number.isSafeInteger(row.max_rowid) &&
    row.max_rowid >= 0
    ? row.max_rowid
    : 0;
}

function resolveBatchNextRowid(
  rows: readonly { readonly rowid: unknown }[],
  batchLimit: number,
  maxRowid: number,
): number {
  if (rows.length < batchLimit) return maxRowid;
  const lastRowid = rows[rows.length - 1]?.rowid;
  return typeof lastRowid === "number" && Number.isSafeInteger(lastRowid) && lastRowid >= 0
    ? lastRowid
    : maxRowid;
}

function readCreditRedemptions(
  db: DatabaseSync,
  afterRowid: number,
  minAtMs: number,
  codexAccountKey: string,
  codexAccountLabel: string,
  antigravityAccountEmail: string | null,
  batchLimit: number,
): { redemptions: CreditRedemptionInput[]; nextRowid: number } {
  try {
    const maxRowid = readTableMaxRowid(db, "quota_credit_redemptions");
    if (maxRowid === 0) return { redemptions: [], nextRowid: 0 };
    const effectiveAfter = maxRowid < afterRowid ? 0 : Math.max(0, afterRowid);
    if (effectiveAfter === maxRowid) return { redemptions: [], nextRowid: maxRowid };

    const rows = db
      .prepare(
        `SELECT rowid, provider, account_key, at_ms
         FROM quota_credit_redemptions
         WHERE rowid > ? AND rowid <= ? AND at_ms >= ?
         ORDER BY rowid ASC
         LIMIT ?`,
      )
      .all(effectiveAfter, maxRowid, minAtMs, batchLimit) as unknown as RawRedemptionRow[];

    const redemptions: CreditRedemptionInput[] = [];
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
      if (parsed.success) redemptions.push(parsed.data);
    }
    return {
      redemptions,
      nextRowid: resolveBatchNextRowid(rows, batchLimit, maxRowid),
    };
  } catch {
    return { redemptions: [], nextRowid: Math.max(0, afterRowid) };
  }
}

const SNAPSHOT_SELECT = `SELECT rowid, provider, account_key, account_label, plan_label, window_id, window_label,
                duration_seconds, captured_at_ms, used_pct, remaining_pct, resets_at_ms, source
         FROM quota_snapshots`;

function readSnapshotPage(
  db: DatabaseSync,
  afterRowid: number,
  minCapturedAtMs: number,
  batchLimit: number,
): { rows: RawSnapshotRow[]; nextRowid: number } {
  // Bound by current max rowid before reading so concurrent writes are picked up on the next tick.
  const maxRowid = readTableMaxRowid(db, "quota_snapshots");
  if (maxRowid === 0) return { rows: [], nextRowid: 0 };
  const effectiveAfter = maxRowid < afterRowid ? 0 : Math.max(0, afterRowid);
  if (effectiveAfter === maxRowid) return { rows: [], nextRowid: maxRowid };

  const rows = db
    .prepare(
      `${SNAPSHOT_SELECT}
       WHERE rowid > ? AND rowid <= ? AND captured_at_ms >= ?
       ORDER BY rowid ASC
       LIMIT ?`,
    )
    .all(effectiveAfter, maxRowid, minCapturedAtMs, batchLimit) as unknown as RawSnapshotRow[];

  return {
    rows,
    nextRowid: resolveBatchNextRowid(rows, batchLimit, maxRowid),
  };
}

export function readPaseoQuotaHistory(
  options: ReadPaseoQuotaHistoryOptions,
): PaseoQuotaHistoryBatch {
  const {
    dbPath,
    afterSnapshotRowid,
    afterRedemptionRowid,
    minCapturedAtMs,
    codexAccountKey,
    codexAccountLabel,
  } = options;
  const antigravityAccountEmail = options.antigravityAccountEmail ?? null;
  const batchLimit = Math.max(1, options.batchLimit ?? DEFAULT_BATCH_LIMIT);
  if (!NodeFS.existsSync(dbPath)) {
    return { snapshots: [], creditRedemptions: [], nextCursor: null };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const page = readSnapshotPage(db, afterSnapshotRowid, minCapturedAtMs, batchLimit);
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

    const { redemptions, nextRowid: redemptionRowid } = readCreditRedemptions(
      db,
      afterRedemptionRowid,
      minCapturedAtMs,
      codexAccountKey,
      codexAccountLabel,
      antigravityAccountEmail,
      batchLimit,
    );

    return {
      snapshots,
      creditRedemptions: redemptions,
      nextCursor: {
        snapshotRowid: page.nextRowid,
        redemptionRowid,
      },
    };
  } catch {
    return { snapshots: [], creditRedemptions: [], nextCursor: null };
  } finally {
    db?.close();
  }
}
