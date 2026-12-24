import { createHash } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "bun:test";
import type { UsageService } from "paseo-token-tally/core";
import type { HubClient } from "@token-tally/hub-client";
import type { IngestPayload, LeaseRequest, SessionPresence, SessionSummary } from "@token-tally/protocol";
import { AgentCollector } from "./collector.js";
import { resolveClaudeIdentity, resolveCodexIdentity } from "./identity.js";
import { limitsFromUsageReports } from "./limits.js";
import { AgentStateStore } from "./state.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tt-agent-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    NodeFS.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Agent identity & lease safety (P1-4, P1-5)", () => {
  it("extracts Codex email from local auth.json JWT before requesting lease", async () => {
    const dir = makeTmpDir();
    const payload = Buffer.from(JSON.stringify({ email: "Alice@Example.com" })).toString("base64url");
    NodeFS.writeFileSync(
      NodePath.join(dir, "auth.json"),
      JSON.stringify({ tokens: { id_token: `hdr.${payload}.sig` } }),
    );
    const id = await resolveCodexIdentity({ codexDirs: [dir], machineId: "pc-1" });
    expect(id.identified).toBe(true);
    expect(id.accountKey).toBe("alice@example.com");
  });

  it("isolates unknown Codex rollouts per machine+dir and never leaks filesystem paths", async () => {
    const dir = makeTmpDir();
    const idA = await resolveCodexIdentity({ codexDirs: [dir], machineId: "pc-1" });
    const idB = await resolveCodexIdentity({ codexDirs: [dir], machineId: "mac-2" });
    expect(idA.identified).toBe(false);
    expect(idA.accountKey).not.toBe("codex-local");
    expect(idA.accountKey).not.toBe(idB.accountKey);
    expect(idA.accountKey).not.toContain(dir);

    const claudeAnon = resolveClaudeIdentity({
      email: null,
      configDir: "C:\\Users\\example\\.claude",
      machineId: "pc-1",
    });
    expect(claudeAnon.accountKey).not.toMatch(/[\\/]/);
    expect(claudeAnon.accountKey).toMatch(/^anon:claude:[a-f0-9]{12}$/);
  });

  it("aligns scan window to UTC hours, persists monotonic seq, and resolves Codex account before lease", async () => {
    const dataDir = makeTmpDir();
    const codexDir = makeTmpDir();
    const jwtPayload = Buffer.from(JSON.stringify({ email: "dev@example.com" })).toString("base64url");
    NodeFS.writeFileSync(
      NodePath.join(codexDir, "auth.json"),
      JSON.stringify({ tokens: { id_token: `a.${jwtPayload}.c` } }),
    );

    const stateStore = new AgentStateStore(dataDir, "test-pc");
    const capturedPayloads: IngestPayload[] = [];
    const capturedLeases: LeaseRequest[] = [];

    const mockHub: HubClient = {
      health: async () => ({
        status: "ok",
        version: "0.1.0",
        uptimeSeconds: 1,
        machinesCount: 1,
        now: "2026-12-19T18:00:00.000Z",
      }),
      ingest: async (payload) => {
        capturedPayloads.push(payload);
        return {
          accepted: true,
          stale: false,
          machineId: payload.machineId,
          seq: payload.seq,
          usageBucketsReplaced: payload.usageBuckets.length,
          activityBucketsReplaced: payload.activityBuckets.length,
          quotaSnapshotsRecorded: payload.quotaSnapshots.length,
          resetsDetected: 0,
          serverTime: "2026-12-19T18:00:00.000Z",
        };
      },
      acquireLease: async (req) => {
        capturedLeases.push(req);
        return {
          granted: false,
          holderMachineId: "other-pc",
          expiresAtMs: Date.now() + 60_000,
          retryAfterSeconds: 60,
        };
      },
      getDashboard: async () => {
        throw new Error("unused");
      },
      getQuotaHistory: async () => {
        throw new Error("unused");
      },
      getWidget: async () => {
        throw new Error("unused");
      },
    };

    const mockUsageService: UsageService = {
      readSummary: async (input) => {
        expect(input.resolution).toBe("hour");
        expect(input.timeZone).toBe("UTC");
        return {
          readAt: "2026-12-19T18:15:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
          buckets: [
            {
              bucket: "2026-12-19T18",
              provider: "claude",
              model: "claude-sonnet-4-5",
              totals: {
                uncachedInputTokens: 100,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 50,
                reasoningTokens: 0,
              },
              costUsd: 0.05,
              categoryCostUsd: { input: 0.03, cacheRead: 0, cacheWrite: 0, output: 0.02 },
              cacheSavingsUsd: 0,
              records: 1,
              unpricedRecords: 0,
            },
          ],
          activityBuckets: [],
          sources: [
            {
              provider: "claude",
              status: "ok",
              sessions: 1,
              scannedFiles: 1,
              message: null,
              storeId: "abc123",
            },
          ],
          pricing: { status: "cached", fetchedAt: null, knownModels: 1 },
          scanDurationMs: 5,
        };
      },
      flush: async () => {},
    };

    const collector = new AgentCollector({
      hubClient: mockHub,
      stateStore,
      dataDir,
      home: codexDir,
      environment: { CODEX_HOME: codexDir },
      pollCodexQuota: true,
      usageService: mockUsageService,
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });

    const first = await collector.collectOnce();
    expect(first.ingestResponse?.seq).toBe(1);
    expect(capturedPayloads[0]?.coverage.untilUtc).toBe("2026-12-19T19:00:00.000Z");
    expect(capturedPayloads[0]?.providers).not.toContain("cursor");
    // Lease used real Codex email rather than hardcoded "codex-local"
    expect(capturedLeases[0]?.accountKey).toBe("dev@example.com");

    const second = await collector.collectOnce();
    expect(second.ingestResponse?.seq).toBe(2);
  });
});

describe("Agent uploads for the Hub's Usage screen", () => {
  it("sends hashed session hours, agent names and this machine's limits", async () => {
    const dataDir = makeTmpDir();
    const sent: IngestPayload[] = [];
    const asked: Array<{ sessionPresence?: boolean }> = [];
    const hub = {
      ingest: async (payload: IngestPayload) => {
        sent.push(payload);
        return {
          accepted: true,
          stale: false,
          machineId: payload.machineId,
          seq: payload.seq,
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsRecorded: 0,
          resetsDetected: 0,
          serverTime: "2026-12-19T18:00:00.000Z",
        };
      },
    } as unknown as HubClient;
    const sessionPresence: SessionPresence[] = [
      {
        provider: "claude",
        sessionId: "raw-session-id",
        buckets: ["2026-12-19T17", "2026-12-19T18"],
        tokens: [40, 2],
        firstAtMs: [1000, 2000],
        attribution: { project: "git:x", agent: "ag-1", inherited: false },
      },
      { provider: "cursor", sessionId: "cursor-1", buckets: ["2026-12-19T18"], attribution: null },
    ];
    const tools: Pick<SessionSummary, "toolPresence"> = {
      toolPresence: [
        {
          provider: "claude",
          sessionId: "raw-session-id",
          buckets: ["2026-12-19T17", "2026-12-19T18"],
          calls: [3, 1],
          results: [900, 0],
          firstAtMs: [1100, 2100],
          attribution: { project: "git:x", agent: "ag-1", inherited: false },
        },
      ],
    };
    const usageService: UsageService = {
      readSummary: async (input) => {
        asked.push(input);
        return {
          readAt: "2026-12-19T18:15:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
          buckets: [],
          activityBuckets: [],
          agents: {
            "ag-1": {
              title: "Fix the widget",
              provider: "claude",
              project: "git:x",
              workspace: "main",
              parentId: null,
              archived: false,
              sessions: 1,
              childSessions: 0,
            },
          },
          sessionPresence,
          ...tools,
          sources: [],
          pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
          scanDurationMs: 1,
        };
      },
      flush: async () => {},
    };
    const report = {
      id: "claude:acct",
      sourceId: "claude",
      sourceLabel: "Claude",
      account: { label: "me@example.com" },
      fetchedAt: "2026-12-19T18:10:00.000Z",
      successfulAt: "2026-12-19T18:10:00.000Z",
      report: {
        status: "available",
        planLabel: "Max",
        windows: [{ id: "five_hour", label: "5h", usedPct: 12, resetsAt: "2026-12-19T20:00:00Z" }],
      },
    };

    const collector = new AgentCollector({
      hubClient: hub,
      stateStore: new AgentStateStore(dataDir, "test-pc"),
      dataDir,
      home: dataDir,
      environment: {},
      usageService,
      readUsageReports: async () => [report],
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });
    await collector.collectOnce();

    expect(asked[0]?.sessionPresence).toBe(true);
    const payload = sent[0]!;
    expect(payload.sessionHours).toHaveLength(1);
    const [hours] = payload.sessionHours!;
    expect(hours).toMatchObject({
      provider: "claude",
      hours: ["2026-12-19T17", "2026-12-19T18"],
      tokens: [40, 2],
      firstAtMs: [1000, 2000],
      attribution: { project: "git:x", agent: "ag-1", inherited: false },
    });
    expect(hours!.session).toMatch(/^[a-f0-9]{32}$/);
    expect(payload.toolHours).toEqual([
      {
        provider: "claude",
        session: hours!.session,
        hours: ["2026-12-19T17", "2026-12-19T18"],
        calls: [3, 1],
        results: [900, 0],
        firstAtMs: [1100, 2100],
        attribution: { project: "git:x", agent: "ag-1", inherited: false },
      },
    ]);
    expect(JSON.stringify(payload)).not.toContain("raw-session-id");
    expect(payload.agents).toEqual({
      "ag-1": {
        title: "Fix the widget",
        provider: "claude",
        project: "git:x",
        workspace: "main",
        parentId: null,
        archived: false,
      },
    });
    expect(payload.limits?.map((r) => [r.id, r.displayName, r.windows])).toEqual([
      ["claude:acct", "Claude (me@example.com)", [{ id: "five_hour", label: "5h", usedPct: 12, resetsAt: "2026-12-19T20:00:00Z" }]],
    ]);
    expect(payload.quotaSnapshots).toEqual([
      expect.objectContaining({ provider: "claude", usedPct: 12, source: "paseo", capturedAtMs: Date.parse("2026-12-19T18:10:00.000Z") }),
    ]);
  });

  it("maps `paseo usage --json` reports to the readings the Limits view shows", () => {
    const readings = limitsFromUsageReports(
      [
        {
          id: "claude:abc",
          sourceId: "claude",
          sourceLabel: "Claude",
          account: { label: "me@example.com" },
          fetchedAt: "2026-12-19T18:00:00.000Z",
          report: {
            status: "available",
            planLabel: "Max",
            windows: [{ id: "5h", label: "5h", usedPct: 20 }],
            balances: [],
            details: [{ label: "Extra", value: "$5" }],
          },
        },
        {
          id: "antigravity:def",
          sourceId: "antigravity",
          sourceLabel: "Antigravity",
          account: {},
          fetchedAt: "2026-12-19T18:00:00.000Z",
          report: { status: "unavailable", problem: { message: "Not signed in" } },
        },
        { id: "codex:x", sourceId: "codex", sourceLabel: "Codex", account: {}, report: { status: "not_fetched" } },
        "garbage",
      ],
    );
    expect(readings).toEqual([
      {
        id: "claude:abc",
        providerId: "claude",
        displayName: "Claude (me@example.com)",
        status: "available",
        planLabel: "Max",
        sourceLabel: "Claude",
        fetchedAt: "2026-12-19T18:00:00.000Z",
        windows: [{ id: "5h", label: "5h", usedPct: 20 }],
        balances: [],
        details: [{ label: "Extra", value: "$5" }],
        error: null,
      },
      {
        id: "antigravity:def",
        providerId: "antigravity",
        displayName: "Antigravity",
        status: "unavailable",
        planLabel: null,
        sourceLabel: "Antigravity",
        fetchedAt: "2026-12-19T18:00:00.000Z",
        windows: [],
        balances: [],
        details: [],
        error: "Not signed in",
      },
    ]);
  });

  it("runs a non-destructive chunked upgrade backfill only after Hub advertises schema v2 with clean sources", async () => {
    const dataDir = makeTmpDir();
    // Pre-seed legacy agent-state.json (has backfilledAt, no backfillVersion -> v1).
    const stateStore = new AgentStateStore(dataDir, "legacy-pc");
    stateStore.markBackfilled("2026-12-01T00:00:00.000Z");

    const sent: IngestPayload[] = [];
    let hubSchemaVersion: number | undefined = undefined;
    let returnStaleOnSeq: number | null = null;
    let sourceMessage: string | null = null;

    const hub = {
      ingest: async (payload: IngestPayload) => {
        sent.push(payload);
        return {
          accepted: true,
          stale: returnStaleOnSeq === payload.seq,
          machineId: payload.machineId,
          seq: payload.seq,
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsRecorded: 0,
          resetsDetected: 0,
          serverTime: "2026-12-19T18:00:00.000Z",
          ...(hubSchemaVersion === undefined ? {} : { hubSchemaVersion }),
        };
      },
    } as unknown as HubClient;

    const usageService: UsageService = {
      readSummary: async () => ({
        readAt: "2026-12-19T18:15:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
        buckets: [],
        activityBuckets: [],
        sessionPresence: [],
        sources: [
          {
            provider: "claude",
            status: "ok",
            sessions: 1,
            scannedFiles: 1,
            message: sourceMessage,
          },
        ],
        pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
        scanDurationMs: 1,
      }),
      flush: async () => {},
    };

    const collector = new AgentCollector({
      hubClient: hub,
      stateStore,
      dataDir,
      home: dataDir,
      environment: {},
      lookbackHours: 48,
      backfillDays: 30,
      upgradeBackfillDays: 65,
      usageService,
      readUsageReports: async () => null,
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });

    // 1. Old Hub (no hubSchemaVersion) -> only sends 48h tick, does NOT bump backfillVersion.
    await collector.collectOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.coverage.complete).toBe(true);
    expect(stateStore.get().backfillVersion).toBeUndefined();

    // 2. New Hub (hubSchemaVersion: 2), but unreadable path on source -> does NOT run/complete upgrade.
    sent.length = 0;
    hubSchemaVersion = 2;
    sourceMessage = "1 path(s) could not be read; usage may be incomplete.";
    await collector.collectOnce();
    expect(sent).toHaveLength(1);
    expect(stateStore.get().backfillVersion).toBeUndefined();

    // 3. Forced backfill (--backfill-days 30) on a legacy install MUST NOT mark backfillVersion = 2.
    sent.length = 0;
    sourceMessage = null;
    await collector.collectOnce({ forceBackfillDays: 30 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.coverage.complete).toBe(true);
    expect(stateStore.get().backfillVersion).toBeUndefined();

    // 4. Clean source, but one historical chunk returns stale: true -> does NOT mark backfillVersion = 2.
    sent.length = 0;
    sourceMessage = null;
    returnStaleOnSeq = stateStore.get().lastSeq + 2;
    await collector.collectOnce();
    expect(sent.length).toBeGreaterThan(1);
    expect(stateStore.get().backfillVersion).toBeUndefined();

    // 5. Clean source + non-stale Hub v2 -> sends 48h complete tick + non-destructive 30d chunks oldest-to-newest, then marks v2.
    sent.length = 0;
    returnStaleOnSeq = null;
    await collector.collectOnce();
    // 65 days total minus 48h (2 days) = 63 historical days -> 3 chunks (30d + 30d + 3d) + 1 normal 48h tick = 4 ingests.
    expect(sent).toHaveLength(4);
    expect(sent[0]?.coverage.complete).toBe(true);
    const historical = sent.slice(1);
    expect(historical.every((p) => p.coverage.complete === false)).toBe(true);
    expect(Date.parse(historical[0]!.coverage.sinceUtc)).toBeLessThan(
      Date.parse(historical[1]!.coverage.sinceUtc),
    );
    expect(historical[historical.length - 1]?.coverage.untilUtc).toBe(sent[0]?.coverage.sinceUtc);
    expect(stateStore.get().backfillVersion).toBe(2);

    // 6. Subsequent tick stays on 48h lookback (1 ingest).
    sent.length = 0;
    await collector.collectOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.coverage.complete).toBe(true);
  });

  it("moves past the Hub's seq after losing its own state, and reports uploads the Hub still ignores", async () => {
    let hubSeq = 40;
    let reportsLastSeq = true;
    const stored: IngestPayload[] = [];
    const hub = {
      ingest: async (payload: IngestPayload) => {
        const stale = payload.seq <= hubSeq;
        if (!stale) {
          hubSeq = payload.seq;
          stored.push(payload);
        }
        return {
          accepted: true,
          stale,
          machineId: payload.machineId,
          seq: payload.seq,
          ...(reportsLastSeq ? { lastSeq: hubSeq } : {}),
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsRecorded: 0,
          resetsDetected: 0,
          hubSchemaVersion: 2,
          serverTime: "2026-12-19T18:00:00.000Z",
        };
      },
    } as unknown as HubClient;
    const usageService: UsageService = {
      readSummary: async () => ({
        readAt: "2026-12-19T18:15:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
        buckets: [],
        activityBuckets: [],
        sessionPresence: [],
        sources: [],
        pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
        scanDurationMs: 1,
      }),
      flush: async () => {},
    };
    const freshCollector = () => {
      const dataDir = makeTmpDir();
      const stateStore = new AgentStateStore(dataDir, "same-pc");
      const collector = new AgentCollector({
        hubClient: hub,
        stateStore,
        dataDir,
        home: dataDir,
        environment: {},
        backfillDays: 60,
        usageService,
        readUsageReports: async () => null,
        now: () => Date.parse("2026-12-19T18:15:30.000Z"),
      });
      return { collector, stateStore };
    };

    // Without a first sync there is nothing to label, and its upload would replace stored hours.
    await expect(freshCollector().collector.collectOnce({ relabelDays: 30 })).rejects.toThrow("has not synced yet");
    expect(stored).toHaveLength(0);

    const recovered = freshCollector();
    expect((await recovered.collector.collectOnce()).rejectedUploads).toBe(0);
    expect(stored.map((p) => p.seq)).toEqual([41, 42]);
    expect(recovered.stateStore.get().backfilledAt).toBeDefined();

    // A Hub that predates lastSeq: nothing is stored, and the tick says so.
    reportsLastSeq = false;
    stored.length = 0;
    const ignored = freshCollector();
    expect((await ignored.collector.collectOnce()).rejectedUploads).toBe(2);
    expect(stored).toHaveLength(0);
    expect(ignored.stateStore.get().backfilledAt).toBeUndefined();

    // The seq passes the Hub's between the two chunks: the tick still reports the lost one.
    hubSeq = 1;
    const partly = freshCollector();
    const result = await partly.collector.collectOnce();
    expect(result.ingestResponse?.stale).toBe(false);
    expect(result.rejectedUploads).toBe(1);
  });

  it("merges colliding dirty and clean project keys before uploading payload.projects", async () => {
    const dataDir = makeTmpDir();
    const sent: IngestPayload[] = [];
    const hub = {
      ingest: async (p: IngestPayload) => {
        sent.push(p);
        return {
          accepted: true,
          hubSchemaVersion: 2,
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsInserted: 0,
          creditRedemptionsInserted: 0,
        };
      },
      acquireLease: async () => ({ granted: false, expiresAtMs: 0 }),
    } as unknown as HubClient;

    const dirtyKey = "git:git/examplepass%40github.com%3aacme/demo";
    const cleanKey = "git:github.com/acme/demo";
    const usageService = {
      readSummary: async () => ({
        generatedAt: "2026-12-19T18:15:30.000Z",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-19T19:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
        buckets: [],
        activityBuckets: [],
        sources: [{ provider: "claude", status: "ok", sessions: 5, scannedFiles: 2 }],
        projects: {
          [dirtyKey]: {
            name: "demo",
            root: null,
            remote: "https://alice:secret@github.com/acme/demo.git",
            sessions: 2,
          },
          [cleanKey]: {
            name: "demo",
            root: "/repo/demo",
            remote: null,
            sessions: 3,
          },
        },
        pricingVersion: "2026-04-01",
      }),
      flush: async () => {},
    } as unknown as UsageService;

    const collector = new AgentCollector({
      hubClient: hub,
      stateStore: new AgentStateStore(dataDir, "test-pc"),
      dataDir,
      home: dataDir,
      environment: {},
      usageService,
      readUsageReports: async () => null,
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });
    await collector.collectOnce();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.projects).toEqual({
      [cleanKey]: {
        name: "demo",
        root: "/repo/demo",
        remote: "https://github.com/acme/demo.git",
        sessions: 5,
      },
    });
  });

  it("syncs local Paseo quota-history.sqlite incrementally, unifies codex-passive, and only advances watermark on accepted non-stale ingest", async () => {
    const dataDir = makeTmpDir();
    const paseoHome = NodePath.join(dataDir, ".paseo");
    const dbDir = NodePath.join(paseoHome, "token-tally");
    NodeFS.mkdirSync(dbDir, { recursive: true });
    const dbPath = NodePath.join(dbDir, "quota-history.sqlite");

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE quota_snapshots (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        window_id TEXT NOT NULL,
        captured_at_ms INTEGER NOT NULL,
        account_label TEXT,
        plan_label TEXT,
        window_label TEXT NOT NULL,
        duration_seconds INTEGER,
        used_pct REAL NOT NULL,
        remaining_pct REAL NOT NULL,
        resets_at_ms INTEGER,
        source TEXT NOT NULL
      );
      CREATE TABLE quota_credit_redemptions (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        at_ms INTEGER NOT NULL
      );
    `);

    const t1 = Date.parse("2026-12-19T12:00:00.000Z");
    const t2 = Date.parse("2026-12-19T13:00:00.000Z");
    const t3 = Date.parse("2026-12-19T14:00:00.000Z");
    const insertSnap = db.prepare(
      `INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertSnap.run("codex", "codex-passive", "weekly", t1, "Local history", null, "Weekly", 604800, 7, 93, null, "passive");
    insertSnap.run("codex", "alice@example.com", "weekly", t2, "alice@example.com", "Pro", "Weekly", 604800, 9, 91, null, "cli");
    insertSnap.run("claude", "alice@example.com", "seven_day", t2, "alice@example.com", "Pro", "Weekly", 604800, 8, 92, null, "paseo");
    insertSnap.run("antigravity", "bob@example.com", "3p-weekly", t2, "bob@example.com", null, "Claude and GPT · Weekly", 604800, 30.8, 69.2, null, "cli");
    db.prepare(`INSERT INTO quota_credit_redemptions VALUES (?, ?, ?)`).run("codex", "codex-passive", t1);
    db.close();

    const sent: IngestPayload[] = [];
    let staleNext = true;
    const hub = {
      ingest: async (p: IngestPayload) => {
        sent.push(p);
        const stale = staleNext;
        staleNext = false;
        return {
          accepted: !stale,
          stale,
          machineId: p.machineId,
          seq: p.seq,
          hubSchemaVersion: 2,
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsRecorded: p.quotaSnapshots.length,
          resetsDetected: 0,
        };
      },
      acquireLease: async () => ({ granted: false, expiresAtMs: 0 }),
    } as unknown as HubClient;

    const usageService = {
      readSummary: async () => ({
        generatedAt: "2026-12-19T18:15:30.000Z",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-19T19:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
        buckets: [],
        activityBuckets: [],
        sources: [{ provider: "claude", status: "ok", sessions: 0, scannedFiles: 0 }],
        pricingVersion: "2026-04-01",
      }),
      flush: async () => {},
    } as unknown as UsageService;

    const stateStore = new AgentStateStore(dataDir, "test-pc");
    stateStore.markBackfilled("2026-12-19T00:00:00.000Z", 2);

    const collector = new AgentCollector({
      hubClient: hub,
      stateStore,
      dataDir,
      home: dataDir,
      environment: { PASEO_HOME: paseoHome },
      usageService,
      readUsageReports: async () => null,
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });

    // Tick 1 returns stale -> rowid cursor must NOT advance
    await collector.collectOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.quotaSnapshots).toHaveLength(4);
    expect(sent[0]!.quotaSnapshots.some((s) => s.accountKey === "codex-passive")).toBe(false);
    expect(sent[0]!.creditRedemptions).toHaveLength(1);
    expect(sent[0]!.creditRedemptions[0]!.accountKey).not.toBe("codex-passive");
    expect(stateStore.get().quotaHistorySnapshotRowid).toBeUndefined();
    expect(stateStore.get().quotaHistoryRedemptionRowid).toBeUndefined();

    // Tick 2 succeeds -> cursor advances to current max rowids
    await collector.collectOnce();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.quotaSnapshots).toHaveLength(4);
    expect(stateStore.get().quotaHistorySnapshotRowid).toBe(4);
    expect(stateStore.get().quotaHistoryRedemptionRowid).toBe(1);

    // Insert a late out-of-order row with captured_at_ms OLDER than t1 (e.g. cached Paseo/passive write)
    // and a newer row at t3; tick 3 must upload BOTH rows via rowid tracking.
    const t0 = Date.parse("2026-12-19T11:30:00.000Z");
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare(`INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("codex", "alice@example.com", "weekly", t0, "alice@example.com", "Pro", "Weekly", 604800, 6, 94, null, "paseo");
    db2
      .prepare(`INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("antigravity", "bob@example.com", "3p-weekly", t3, "bob@example.com", null, "Claude and GPT · Weekly", 604800, 35, 65, null, "paseo");
    db2.close();

    await collector.collectOnce();
    expect(sent).toHaveLength(3);
    expect(sent[2]!.quotaSnapshots.map((s) => s.capturedAtMs)).toEqual([t0, t3]);
    expect(stateStore.get().quotaHistorySnapshotRowid).toBe(6);

    // Tick 4 with no new rows uploads zero history snapshots and keeps cursor stable
    await collector.collectOnce();
    expect(sent).toHaveLength(4);
    expect(sent[3]!.quotaSnapshots).toHaveLength(0);
    expect(stateStore.get().quotaHistorySnapshotRowid).toBe(6);

    // Reloading state from disk preserves rowid cursors
    const reloaded = new AgentStateStore(dataDir);
    expect(reloaded.get().quotaHistorySnapshotRowid).toBe(6);
    expect(reloaded.get().quotaHistoryRedemptionRowid).toBe(1);
  });

  it("paginates same-millisecond rows cleanly via rowid and resets cursor if DB is recreated", async () => {
    const dataDir = makeTmpDir();
    const dbPath = NodePath.join(dataDir, "quota-history.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE quota_snapshots (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        window_id TEXT NOT NULL,
        captured_at_ms INTEGER NOT NULL,
        account_label TEXT,
        plan_label TEXT,
        window_label TEXT NOT NULL,
        duration_seconds INTEGER,
        used_pct REAL NOT NULL,
        remaining_pct REAL NOT NULL,
        resets_at_ms INTEGER,
        source TEXT NOT NULL
      );
    `);
    const t1 = Date.parse("2026-12-19T12:00:00.000Z");
    const t2 = Date.parse("2026-12-19T12:05:00.000Z");
    const ins = db.prepare(`INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run("antigravity", "a@example.com", "gemini-5h", t1, "a@example.com", null, "Gemini · 5h", 18000, 0, 100, null, "paseo");
    ins.run("antigravity", "a@example.com", "gemini-weekly", t2, "a@example.com", null, "Gemini · Weekly", 604800, 29, 71, null, "paseo");
    ins.run("antigravity", "a@example.com", "3p-weekly", t2, "a@example.com", null, "Claude and GPT · Weekly", 604800, 31, 69, null, "paseo");
    db.close();

    const sent: IngestPayload[] = [];
    const hub = {
      ingest: async (p: IngestPayload) => {
        sent.push(p);
        return {
          accepted: true,
          stale: false,
          machineId: p.machineId,
          seq: p.seq,
          hubSchemaVersion: 2,
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsRecorded: p.quotaSnapshots.length,
          resetsDetected: 0,
        };
      },
      acquireLease: async () => ({ granted: false, expiresAtMs: 0 }),
    } as unknown as HubClient;
    const usageService = {
      readSummary: async () => ({
        generatedAt: "2026-12-19T18:15:30.000Z",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-19T19:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
        buckets: [],
        activityBuckets: [],
        sources: [{ provider: "antigravity", status: "ok", sessions: 0, scannedFiles: 0 }],
        pricingVersion: "2026-04-01",
      }),
      flush: async () => {},
    } as unknown as UsageService;

    const stateStore = new AgentStateStore(dataDir, "test-pc");
    stateStore.markBackfilled("2026-12-19T00:00:00.000Z", 2);
    const collector = new AgentCollector({
      hubClient: hub,
      stateStore,
      dataDir,
      home: dataDir,
      environment: {},
      usageService,
      readUsageReports: async () => null,
      paseoQuotaHistoryDbPath: dbPath,
      quotaHistoryBatchLimit: 2,
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });

    await collector.collectOnce();
    expect(stateStore.get().quotaHistorySnapshotRowid).toBe(2);
    await collector.collectOnce();
    expect(stateStore.get().quotaHistorySnapshotRowid).toBe(3);

    const allWindowIds = sent.flatMap((p) => p.quotaSnapshots.map((s) => s.windowId));
    expect(allWindowIds).toEqual(["gemini-5h", "gemini-weekly", "3p-weekly"]);

    // Recreate DB with a single row (max rowid 1 < stored 3) -> cursor must reset and read row 1.
    NodeFS.unlinkSync(dbPath);
    const dbRecreated = new DatabaseSync(dbPath);
    dbRecreated.exec(`
      CREATE TABLE quota_snapshots (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        window_id TEXT NOT NULL,
        captured_at_ms INTEGER NOT NULL,
        account_label TEXT,
        plan_label TEXT,
        window_label TEXT NOT NULL,
        duration_seconds INTEGER,
        used_pct REAL NOT NULL,
        remaining_pct REAL NOT NULL,
        resets_at_ms INTEGER,
        source TEXT NOT NULL
      );
    `);
    dbRecreated
      .prepare(`INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("antigravity", "a@example.com", "recreated-window", t2, "a@example.com", null, "Recreated", 3600, 5, 95, null, "paseo");
    dbRecreated.close();

    await collector.collectOnce();
    expect(sent[2]!.quotaSnapshots.map((s) => s.windowId)).toEqual(["recreated-window"]);
    expect(stateStore.get().quotaHistorySnapshotRowid).toBe(1);
  });

  it("degrades cleanly on unreadable DB and skips rows older than minCapturedAtMs", async () => {
    const dataDir = makeTmpDir();
    const { readPaseoQuotaHistory } = await import("./paseoQuotaHistory.js");

    const corruptPath = NodePath.join(dataDir, "corrupt.sqlite");
    NodeFS.writeFileSync(corruptPath, "not a sqlite database");
    expect(
      readPaseoQuotaHistory({
        dbPath: corruptPath,
        afterSnapshotRowid: 0,
        afterRedemptionRowid: 0,
        minCapturedAtMs: 0,
        codexAccountKey: "codex@example.com",
        codexAccountLabel: "codex@example.com",
      }),
    ).toEqual({ snapshots: [], creditRedemptions: [], nextCursor: null });

    const dbPath = NodePath.join(dataDir, "retention.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE quota_snapshots (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        window_id TEXT NOT NULL,
        captured_at_ms INTEGER NOT NULL,
        account_label TEXT,
        plan_label TEXT,
        window_label TEXT NOT NULL,
        duration_seconds INTEGER,
        used_pct REAL NOT NULL,
        remaining_pct REAL NOT NULL,
        resets_at_ms INTEGER,
        source TEXT NOT NULL
      );
    `);
    const oldMs = Date.parse("2025-01-01T00:00:00.000Z");
    const freshMs = Date.parse("2026-12-19T12:00:00.000Z");
    const ins = db.prepare(`INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run("antigravity", "a@example.com", "old-row", oldMs, "a@example.com", null, "Old", 3600, 10, 90, null, "paseo");
    ins.run("antigravity", "a@example.com", "fresh-row", freshMs, "a@example.com", null, "Fresh", 3600, 20, 80, null, "paseo");
    db.close();

    const batch = readPaseoQuotaHistory({
      dbPath,
      afterSnapshotRowid: 0,
      afterRedemptionRowid: 0,
      minCapturedAtMs: Date.parse("2026-06-01T00:00:00.000Z"),
      codexAccountKey: "codex@example.com",
      codexAccountLabel: "codex@example.com",
    });
    expect(batch.snapshots.map((s) => s.windowId)).toEqual(["fresh-row"]);
    expect(batch.nextCursor).toEqual({ snapshotRowid: 2, redemptionRowid: 0 });
  });

  it("enriches bare Antigravity reports and generic history rows with the default consumer OAuth email", async () => {
    const dataDir = makeTmpDir();
    const tokenDir = NodePath.join(dataDir, ".gemini", "antigravity-cli");
    NodeFS.mkdirSync(tokenDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(tokenDir, "antigravity-oauth-token"),
      JSON.stringify({ auth_method: "consumer", id_token_email: "User@Example.COM" }),
    );

    const dbPath = NodePath.join(dataDir, "quota-history.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE quota_snapshots (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        window_id TEXT NOT NULL,
        captured_at_ms INTEGER NOT NULL,
        account_label TEXT,
        plan_label TEXT,
        window_label TEXT NOT NULL,
        duration_seconds INTEGER,
        used_pct REAL NOT NULL,
        remaining_pct REAL NOT NULL,
        resets_at_ms INTEGER,
        source TEXT NOT NULL
      );
    `);
    db.prepare(`INSERT INTO quota_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "antigravity",
      "antigravity",
      "3p-weekly",
      Date.parse("2026-12-20T08:00:00.000Z"),
      "Antigravity",
      null,
      "Claude and GPT · Weekly",
      604800,
      10,
      90,
      null,
      "paseo",
    );
    db.close();

    const sent: IngestPayload[] = [];
    const hub = {
      ingest: async (p: IngestPayload) => {
        sent.push(p);
        return {
          accepted: true,
          stale: false,
          machineId: p.machineId,
          seq: p.seq,
          hubSchemaVersion: 2,
          usageBucketsReplaced: 0,
          activityBucketsReplaced: 0,
          quotaSnapshotsRecorded: p.quotaSnapshots.length,
          resetsDetected: 0,
        };
      },
      acquireLease: async () => ({ granted: false, expiresAtMs: 0 }),
    } as unknown as HubClient;
    const usageService = {
      readSummary: async () => ({
        generatedAt: "2026-12-21T15:00:00.000Z",
        since: "2026-12-21T00:00:00.000Z",
        until: "2026-12-21T16:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
        buckets: [],
        activityBuckets: [],
        sources: [{ provider: "antigravity", status: "ok", sessions: 0, scannedFiles: 0 }],
        pricingVersion: "2026-04-01",
      }),
      flush: async () => {},
    } as unknown as UsageService;

    const stateStore = new AgentStateStore(dataDir, "test-pc");
    stateStore.markBackfilled("2026-12-20T00:00:00.000Z", 2);
    const collector = new AgentCollector({
      hubClient: hub,
      stateStore,
      dataDir,
      home: dataDir,
      environment: {},
      usageService,
      paseoQuotaHistoryDbPath: dbPath,
      readUsageReports: async () => [
        {
          id: "antigravity:bare",
          sourceId: "antigravity",
          sourceLabel: "Antigravity",
          account: {},
          fetchedAt: "2026-12-21T15:00:00.000Z",
          report: {
            status: "available",
            windows: [
              {
                id: "3p-weekly",
                label: "Claude and GPT · Weekly",
                usedPct: 30,
                remainingPct: 70,
                durationSeconds: 604800,
              },
            ],
          },
        },
      ],
      now: () => Date.parse("2026-12-21T15:00:00.000Z"),
    });

    await collector.collectOnce();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.limits?.[0]?.displayName).toBe("Antigravity (user@example.com)");
    expect(sent[0]!.quotaSnapshots.every((s) => s.accountKey === "user@example.com")).toBe(true);
    expect(sent[0]!.quotaSnapshots).toHaveLength(2);
  });
});

describe("Usage sources", () => {
  it("labels each session's source without moving its project", async () => {
    const home = makeTmpDir();
    const environment = { CODEX_HOME: NodePath.join(home, ".codex"), CLAUDE_CONFIG_DIR: NodePath.join(home, ".claude") };
    const write = (path: string, text: string | Buffer) => {
      const file = NodePath.join(home, path);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, text);
    };
    const folder = (path: string) => {
      const dir = NodePath.join(home, path);
      NodeFS.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const lines = (...records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");
    const app = folder("code/app");
    const nested = folder("code/app/packages/web");
    const worktree = folder("worktrees/ab12/fix");
    write(".paseo/config.json", JSON.stringify({ worktrees: { root: "~/worktrees" } }));

    let minute = 0;
    const at = () => new Date(Date.parse("2026-12-19T17:00:00.000Z") + (minute += 1) * 60_000).toISOString();
    const claude = (id: string, cwd: string, entrypoint?: string) => {
      const timestamp = at();
      write(
        `.claude/projects/p/${id}.jsonl`,
        lines(
          { type: "summary", summary: "…" },
          { type: "user", sessionId: id, cwd, timestamp, ...(entrypoint ? { entrypoint } : {}) },
          {
            type: "assistant", sessionId: id, cwd, timestamp, requestId: `r-${id}`,
            message: { id: `m-${id}`, model: "claude-sonnet-5", usage: { input_tokens: 10, output_tokens: 0 } },
          },
        ),
      );
    };
    const codex = (id: string, cwd: string, meta: Record<string, unknown>, compress = false) => {
      const text = lines(
        { timestamp: at(), type: "session_meta", payload: { id, cwd, ...meta } },
        { timestamp: at(), type: "turn_context", payload: { model: "gpt-6" } },
        {
          timestamp: at(), type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 }, total_token_usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 } } },
        },
      );
      const path = `.codex/sessions/2026/12/19/rollout-${id}.jsonl`;
      if (compress) write(`${path}.zst`, zstdCompressSync(text));
      else write(path, text);
    };
    const spawnedBy = (parent: string) => ({ source: { subagent: { thread_spawn: { parent_thread_id: parent } } } });

    claude("c-agent", app, "sdk-cli");
    claude("c-old", app, "sdk-cli");
    claude("c-cli", nested, "cli");
    claude("c-t3", app, "t3-code");
    claude("c-desktop", app, "claude-desktop");
    claude("c-worktree", worktree, "sdk-cli");
    claude("c-sdk", app, "sdk-cli");
    claude("c-plain", app);
    codex("x-agent-child", app, { originator: "codex_cli_rs", ...spawnedBy("x-agent") });
    codex("x-cli", app, { originator: "codex_cli_rs", source: "cli" }, true);
    codex("x-cli-child", nested, { originator: "codex_cli_rs", ...spawnedBy("x-cli") });
    codex("x-desktop", app, { originator: "Codex Desktop", source: "vscode" });
    codex("x-server", app, { originator: "codex_cli_rs", source: "vscode" });

    const agent = (id: string) => ({ id, title: id, provider: "claude", cwd: app, projectRoot: app, parentId: null, archived: false, workspace: null });
    write(
      ".paseo/plugin-data/token-tally/agent-directory.json",
      JSON.stringify({ version: 1, entries: [["c-agent", agent("ag-1")], ["x-agent", agent("ag-2")]] }),
    );
    const db = new DatabaseSync(NodePath.join(home, ".paseo", "paseo.db"));
    db.exec(`
      CREATE TABLE agents (id TEXT PRIMARY KEY, cwd TEXT NOT NULL);
      CREATE TABLE agent_provider_sessions (agent_id TEXT, provider TEXT, session_id TEXT, is_current INTEGER, is_session_id INTEGER);
    `);
    db.prepare(`INSERT INTO agents VALUES ('ag-1', ?)`).run(app);
    db.prepare(`INSERT INTO agent_provider_sessions VALUES ('ag-1', 'claude', 'c-old', 0, 1)`).run();
    db.close();

    const sent: IngestPayload[] = [];
    const hub = {
      ingest: async (payload: IngestPayload) => {
        sent.push(payload);
        return {
          accepted: true, stale: false, machineId: payload.machineId, seq: payload.seq,
          usageBucketsReplaced: 0, activityBucketsReplaced: 0, quotaSnapshotsRecorded: 0, resetsDetected: 0,
          serverTime: "2026-12-19T18:00:00.000Z",
        };
      },
    } as unknown as HubClient;
    const dataDir = makeTmpDir();
    const collector = new AgentCollector({
      hubClient: hub, stateStore: new AgentStateStore(dataDir, "test-pc"), dataDir, home, environment,
      readUsageReports: async () => null,
      now: () => Date.parse("2026-12-19T18:15:30.000Z"),
    });
    await collector.collectOnce();
    await collector.flush();

    const payload = sent[0]!;
    const seen = Object.fromEntries(
      (payload.sessionHours ?? []).map((s) => [s.session, [s.attribution?.agent, s.attribution?.project, s.attribution?.inherited]]),
    );
    const of = (provider: string, id: string) =>
      seen[createHash("sha256").update(`${provider}\0${id}`).digest("hex").slice(0, 32)];
    expect({
      agent: of("claude", "c-agent"),
      old: of("claude", "c-old"),
      cli: of("claude", "c-cli"),
      t3: of("claude", "c-t3"),
      desktop: of("claude", "c-desktop"),
      worktree: of("claude", "c-worktree"),
      sdk: of("claude", "c-sdk"),
      plain: of("claude", "c-plain"),
      codexAgentChild: of("codex", "x-agent-child"),
      codexCli: of("codex", "x-cli"),
      codexCliChild: of("codex", "x-cli-child"),
      codexDesktop: of("codex", "x-desktop"),
      codexServer: of("codex", "x-server"),
    }).toEqual({
      agent: ["ag-1", "dir:app", false],
      old: ["source:paseo", "dir:app", false],
      cli: ["source:cli", "dir:app", false],
      t3: ["source:t3-code", "dir:app", false],
      desktop: ["source:desktop", "dir:app", false],
      worktree: ["source:paseo", "dir:fix", false],
      sdk: [null, "dir:app", false],
      plain: [null, "dir:app", false],
      codexAgentChild: ["ag-2", "dir:app", true],
      codexCli: ["source:cli", "dir:app", false],
      codexCliChild: ["source:cli", "dir:app", false],
      codexDesktop: ["source:desktop", "dir:app", false],
      codexServer: [null, "dir:app", false],
    });
    expect(Object.keys(payload.agents ?? {}).sort()).toEqual(["ag-1", "ag-2"]);

    NodeFS.rmSync(NodePath.join(home, ".claude/projects/p/c-t3.jsonl"));
    const restarted = new AgentCollector({
      hubClient: hub, stateStore: new AgentStateStore(dataDir, "test-pc"), dataDir, home, environment,
      readUsageReports: async () => null,
      now: () => Date.parse("2026-12-19T18:20:30.000Z"),
    });
    await restarted.collectOnce();
    const after = sent.at(-1)!.usageBuckets.filter((b) => b.agent === "source:t3-code");
    expect(after.map((b) => b.totals.uncachedInputTokens)).toEqual([10]);
  });
});
