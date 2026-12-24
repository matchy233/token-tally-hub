import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { QuotaHistoryCursor } from "./paseoQuotaHistory.js";

export interface AgentState {
  readonly machineId: string;
  readonly lastSeq: number;
  readonly backfilledAt?: string;
  readonly backfillVersion?: number;
  readonly quotaHistorySnapshotRowid?: number;
  readonly quotaHistoryRedemptionRowid?: number;
}

export function defaultAgentDataDir(home: string = NodeOS.homedir()): string {
  if (process.platform === "win32" && process.env["LOCALAPPDATA"]) {
    return NodePath.join(process.env["LOCALAPPDATA"], "token-tally-agent");
  }
  if (process.platform === "darwin") {
    return NodePath.join(home, "Library", "Application Support", "token-tally-agent");
  }
  const xdg = process.env["XDG_STATE_HOME"] || NodePath.join(home, ".local", "state");
  return NodePath.join(xdg, "token-tally-agent");
}

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function sanitizeMachineId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "machine";
}

export class AgentStateStore {
  private readonly filePath: string;
  private state: AgentState;

  constructor(dataDir: string, overrideMachineId?: string) {
    NodeFS.mkdirSync(dataDir, { recursive: true });
    this.filePath = NodePath.join(dataDir, "agent-state.json");
    this.state = this.load(overrideMachineId);
  }

  private load(overrideMachineId?: string): AgentState {
    try {
      const raw = JSON.parse(NodeFS.readFileSync(this.filePath, "utf8")) as Partial<AgentState>;
      const machineId =
        overrideMachineId?.trim() ||
        (typeof raw.machineId === "string" && raw.machineId.trim()) ||
        this.generateMachineId();
      const lastSeq =
        typeof raw.lastSeq === "number" && Number.isInteger(raw.lastSeq) && raw.lastSeq >= 0
          ? raw.lastSeq
          : 0;
      const backfillVersion =
        typeof raw.backfillVersion === "number" &&
        Number.isInteger(raw.backfillVersion) &&
        raw.backfillVersion > 0
          ? raw.backfillVersion
          : undefined;
      const quotaHistorySnapshotRowid = readNonNegativeInt(raw.quotaHistorySnapshotRowid);
      const quotaHistoryRedemptionRowid = readNonNegativeInt(raw.quotaHistoryRedemptionRowid);
      const state: AgentState = {
        machineId: sanitizeMachineId(machineId),
        lastSeq,
        ...(typeof raw.backfilledAt === "string" ? { backfilledAt: raw.backfilledAt } : {}),
        ...(backfillVersion !== undefined ? { backfillVersion } : {}),
        ...(quotaHistorySnapshotRowid !== undefined ? { quotaHistorySnapshotRowid } : {}),
        ...(quotaHistoryRedemptionRowid !== undefined ? { quotaHistoryRedemptionRowid } : {}),
      };
      this.persist(state);
      return state;
    } catch {
      const state: AgentState = {
        machineId: sanitizeMachineId(overrideMachineId?.trim() || this.generateMachineId()),
        lastSeq: 0,
      };
      this.persist(state);
      return state;
    }
  }

  private generateMachineId(): string {
    const hostSlug = sanitizeMachineId(NodeOS.hostname().toLowerCase()).slice(0, 24);
    const suffix = NodeCrypto.randomBytes(4).toString("hex");
    return `${hostSlug}-${suffix}`;
  }

  private persist(state: AgentState): void {
    const tmp = `${this.filePath}.tmp`;
    NodeFS.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    NodeFS.renameSync(tmp, this.filePath);
  }

  get(): AgentState {
    return this.state;
  }

  /** The next seq is above both this agent's last one and `floor`, the Hub's last one when known. */
  nextSeq(floor = 0): number {
    const next: AgentState = {
      ...this.state,
      lastSeq: Math.max(this.state.lastSeq, floor) + 1,
    };
    this.state = next;
    this.persist(next);
    return next.lastSeq;
  }

  markBackfilled(isoTimestamp: string, version?: number): void {
    const next: AgentState = {
      ...this.state,
      backfilledAt: isoTimestamp,
      ...(version !== undefined ? { backfillVersion: version } : {}),
    };
    this.state = next;
    this.persist(next);
  }

  markQuotaHistorySynced(cursor: QuotaHistoryCursor): void {
    const snapshotRowid = readNonNegativeInt(cursor.snapshotRowid);
    const redemptionRowid = readNonNegativeInt(cursor.redemptionRowid);
    if (snapshotRowid === undefined || redemptionRowid === undefined) return;
    if (
      this.state.quotaHistorySnapshotRowid === snapshotRowid &&
      this.state.quotaHistoryRedemptionRowid === redemptionRowid
    ) {
      return;
    }
    const next: AgentState = {
      ...this.state,
      quotaHistorySnapshotRowid: snapshotRowid,
      quotaHistoryRedemptionRowid: redemptionRowid,
    };
    this.state = next;
    this.persist(next);
  }
}
