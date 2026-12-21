import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type { UsageService } from "paseo-token-tally/core";
import type { HubClient } from "@token-tally/hub-client";
import type { IngestPayload, LeaseRequest } from "@token-tally/protocol";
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
    NodeFS.rmSync(d, { recursive: true, force: true });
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
          sessionPresence: [
            {
              provider: "claude",
              sessionId: "raw-session-id",
              buckets: ["2026-12-19T17", "2026-12-19T18"],
              attribution: { project: "git:x", agent: "ag-1", inherited: false },
            },
            { provider: "cursor", sessionId: "cursor-1", buckets: ["2026-12-19T18"], attribution: null },
          ],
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
      attribution: { project: "git:x", agent: "ag-1", inherited: false },
    });
    expect(hours!.session).toMatch(/^[a-f0-9]{32}$/);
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
});
