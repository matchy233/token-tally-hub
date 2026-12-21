import { afterEach, describe, expect, it } from "bun:test";
import { createHubClient } from "@token-tally/hub-client";
import type { IngestPayload } from "@token-tally/protocol";
import { loadHubConfig, validateHubSecurity } from "./config.js";
import { createHubHttpServer } from "./http.js";
import { HubStore } from "./store.js";

function makeIngest(overrides: Partial<IngestPayload> = {}): IngestPayload {
  return {
    schemaVersion: 1,
    machineId: "pc-1",
    machineName: "Match Desktop",
    platform: "win32",
    agentVersion: "0.1.0",
    seq: 1,
    sentAt: "2026-12-19T18:00:00.000Z",
    reportedTimeZone: "America/New_York",
    coverage: {
      sinceUtc: "2026-12-19T00:00:00.000Z",
      untilUtc: "2026-12-19T20:00:00.000Z",
      complete: true,
    },
    providers: ["claude"],
    usageBuckets: [
      {
        bucket: "2026-12-19T17",
        provider: "claude",
        model: "claude-sonnet-4-5",
        totals: {
          uncachedInputTokens: 1000,
          cachedInputTokens: 500,
          cacheCreationTokens: 100,
          outputTokens: 400,
          reasoningTokens: 0,
        },
        costUsd: 0.25,
        categoryCostUsd: { input: 0.1, cacheRead: 0.02, cacheWrite: 0.03, output: 0.1 },
        cacheSavingsUsd: 0.05,
        records: 4,
        unpricedRecords: 0,
      },
    ],
    activityBuckets: [
      {
        bucket: "2026-12-19T17",
        provider: "claude",
        kind: "tool",
        name: "read_file",
        calls: 5,
        errors: 1,
      },
    ],
    sources: [
      {
        provider: "claude",
        sourceId: "store-a",
        storeId: "shared-store-1",
        status: "ok",
        sessions: 2,
        scannedFiles: 3,
      },
    ],
    quotaSnapshots: [],
    creditRedemptions: [],
    ...overrides,
  };
}

describe("Hub security policy (P0-2)", () => {
  it("refuses non-loopback bind without both ingest and read tokens", () => {
    expect(() =>
      validateHubSecurity({ host: "0.0.0.0", ingestToken: null, readToken: null }),
    ).toThrow(/HUB_INGEST_TOKEN.*HUB_READ_TOKEN/);

    expect(() =>
      validateHubSecurity({ host: "0.0.0.0", ingestToken: "only-ingest", readToken: null }),
    ).toThrow(/HUB_READ_TOKEN/);

    expect(() =>
      validateHubSecurity({ host: "127.0.0.1", ingestToken: null, readToken: null }),
    ).not.toThrow();

    const ok = validateHubSecurity({
      host: "0.0.0.0",
      ingestToken: "write-secret",
      readToken: "read-secret",
    });
    expect(ok.warnings).toHaveLength(0);
  });

  it("lets an operator on a trusted network turn token auth off with HUB_AUTH=off", () => {
    const open = loadHubConfig({ HUB_HOST: "0.0.0.0", HUB_AUTH: "off" }, process.cwd());
    expect(open.auth).toBe("off");
    expect(() => validateHubSecurity(open)).not.toThrow();

    const defaulted = loadHubConfig({ HUB_HOST: "0.0.0.0" }, process.cwd());
    expect(defaulted.auth).toBe("tokens");
    expect(() => validateHubSecurity(defaulted)).toThrow(/HUB_INGEST_TOKEN/);

    expect(() => loadHubConfig({ HUB_AUTH: "off", HUB_READ_TOKEN: "x" }, process.cwd())).toThrow(/HUB_AUTH=off/);
    expect(() => loadHubConfig({ HUB_AUTH: "maybe" }, process.cwd())).toThrow(/HUB_AUTH/);
  });
});

describe("Hub HTTP server with HUB_AUTH=off", () => {
  it("accepts ingest and serves the dashboard without any token", async () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const config = { ...loadHubConfig({ HUB_HOST: "0.0.0.0", HUB_AUTH: "off" }, process.cwd()), port: 0 };
    validateHubSecurity(config);
    const server = createHubHttpServer({ store, config, now: () => Date.parse("2026-12-19T20:00:00.000Z") });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    try {
      const client = createHubClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      expect((await client.ingest(makeIngest())).accepted).toBe(true);
      expect((await client.getDashboard({ range: "7d", tz: "UTC" })).machines).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});

describe("Hub HTTP server for the Usage screen", () => {
  it("lists machines and answers one machine's summary for the window the screen asks for", async () => {
    const store = new HubStore({ dbPath: ":memory:", retentionDays: 120 });
    const config = { ...loadHubConfig({}, process.cwd()), port: 0 };
    const server = createHubHttpServer({ store, config, now: () => Date.parse("2026-12-19T20:00:00.000Z") });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    try {
      const client = createHubClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      await client.ingest(makeIngest());
      const mini = makeIngest({ machineId: "mini", machineName: "Mini" });
      await client.ingest({
        ...mini,
        usageBuckets: mini.usageBuckets.map((entry) => ({ ...entry, costUsd: 1.5 })),
      });

      const listed = await client.getMachines();
      expect(listed.machines.map((m) => m.machineName).sort()).toEqual(["Match Desktop", "Mini"]);
      expect(listed.retentionDays).toBe(120);

      const day = {
        since: "2026-12-19T05:00:00.000Z",
        until: "2026-12-20T05:00:00.000Z",
        resolution: "hour" as const,
        timeZone: "America/New_York",
      };
      const desk = await client.getUsageSummary({ machineId: "pc-1", ...day });
      expect(desk.buckets.map((b) => [b.bucket, b.costUsd])).toEqual([["2026-12-19T12", 0.25]]);
      expect(desk.sources.map((s) => s.storeId)).toEqual(["shared-store-1"]);
      const miniDay = await client.getUsageSummary({ machineId: "mini", ...day });
      expect(miniDay.buckets.map((b) => b.costUsd)).toEqual([1.5]);

      const before = await client.getUsageSummary({
        ...day,
        machineId: "pc-1",
        since: "2026-12-18T05:00:00.000Z",
        until: "2026-12-19T05:00:00.000Z",
      });
      expect(before.buckets).toEqual([]);

      await expect(client.getUsageSummary({ ...day, machineId: "nope" })).rejects.toThrow(/404/);

      const fiveHours = await client.getQuotaHistory({ days: 1, bucketMinutes: 10 });
      expect(fiveHours.bucketMinutes).toBe(10);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("counts each session once per window the screen asks for and names the agents", async () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const config = { ...loadHubConfig({}, process.cwd()), port: 0 };
    const server = createHubHttpServer({ store, config, now: () => Date.parse("2026-12-19T20:00:00.000Z") });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    try {
      const client = createHubClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      const base = makeIngest();
      await client.ingest({
        ...base,
        sources: base.sources.map((s) => ({ ...s, sessions: 7 })),
        projects: { "git:x": { name: "x", root: null, remote: null, sessions: 99 } },
        agents: {
          "ag-1": {
            title: "Fix the widget",
            provider: "claude",
            project: "git:x",
            workspace: null,
            parentId: null,
            archived: false,
          },
        },
        sessionHours: [
          {
            provider: "claude",
            session: "a",
            hours: ["2026-12-19T13", "2026-12-19T17"],
            attribution: { project: "git:x", agent: "ag-1", inherited: false },
          },
          {
            provider: "claude",
            session: "b",
            hours: ["2026-12-19T17"],
            attribution: { project: "git:x", agent: null, inherited: false },
          },
          { provider: "claude", session: "c", hours: ["2026-12-19T02"], attribution: null },
        ],
      });

      const window = (since: string, until: string) =>
        client.getUsageSummary({ machineId: "pc-1", since, until, resolution: "hour", timeZone: "UTC" });

      const late = await window("2026-12-19T05:00:00.000Z", "2026-12-20T05:00:00.000Z");
      expect(late.sources.find((s) => s.provider === "claude")?.sessions).toBe(2);
      expect(late.projects?.["git:x"]?.sessions).toBe(2);
      expect(late.agents?.["ag-1"]).toMatchObject({ title: "Fix the widget", sessions: 1, childSessions: 0 });
      expect(late.outsideSessions).toBe(1);

      const early = await window("2026-12-19T00:00:00.000Z", "2026-12-19T14:00:00.000Z");
      expect(early.sources.find((s) => s.provider === "claude")?.sessions).toBe(2);
      expect(early.projects?.["git:x"]?.sessions).toBe(1);
      expect(early.outsideSessions).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("serves the newest limits reading of each account across machines", async () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const config = { ...loadHubConfig({}, process.cwd()), port: 0 };
    const server = createHubHttpServer({ store, config, now: () => Date.parse("2026-12-19T20:00:00.000Z") });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const reading = (id: string, fetchedAt: string, usedPct: number) => ({
      id,
      providerId: "claude",
      displayName: "Claude (me)",
      status: "available",
      planLabel: "Max",
      sourceLabel: "Claude",
      fetchedAt,
      windows: [{ id: "5h", label: "5h", usedPct, remainingPct: 100 - usedPct, resetsAt: null }],
      balances: [],
      details: [],
      error: null,
    });
    try {
      const client = createHubClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      expect((await client.getLimits()).providers).toEqual([]);
      await client.ingest(
        makeIngest({
          limits: [
            reading("claude:acct", "2026-12-19T19:00:00.000Z", 10),
            reading("codex:acct", "2026-12-19T19:00:00.000Z", 5),
          ],
        }),
      );
      await client.ingest(
        makeIngest({
          machineId: "mini",
          machineName: "Mini",
          limits: [reading("claude:acct", "2026-12-19T19:30:00.000Z", 40)],
        }),
      );

      const limits = await client.getLimits();
      expect(limits.providers.map((p) => [p.id, p.windows[0]?.["usedPct"]])).toEqual([
        ["claude:acct", 40],
        ["codex:acct", 5],
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});

describe("HubStore correctness (P1-1..P1-4, P2-1)", () => {
  const stores: HubStore[] = [];
  afterEach(() => {
    while (stores.length > 0) stores.pop()?.close();
  });

  function openStore(): HubStore {
    const s = new HubStore({ dbPath: ":memory:", retentionDays: 30 });
    stores.push(s);
    return s;
  }

  it("preserves history outside coverage, replaces inside coverage atomically, and rejects stale seq (P1-1)", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");

    // Day 1 history (Dec 18)
    store.ingest(
      makeIngest({
        seq: 1,
        coverage: {
          sinceUtc: "2026-12-18T00:00:00.000Z",
          untilUtc: "2026-12-19T00:00:00.000Z",
          complete: true,
        },
        usageBuckets: [
          {
            ...makeIngest().usageBuckets[0]!,
            bucket: "2026-12-18T12",
            costUsd: 1.5,
          },
        ],
      }),
      nowMs,
    );

    // Day 2 snapshot (Dec 19) must NOT erase Dec 18
    store.ingest(
      makeIngest({
        seq: 2,
        coverage: {
          sinceUtc: "2026-12-19T00:00:00.000Z",
          untilUtc: "2026-12-19T20:00:00.000Z",
          complete: true,
        },
        usageBuckets: [
          {
            ...makeIngest().usageBuckets[0]!,
            bucket: "2026-12-19T10",
            costUsd: 0.75,
          },
        ],
      }),
      nowMs,
    );

    // Stale seq=1 arrives late -> ignored
    const staleRes = store.ingest(
      makeIngest({
        seq: 1,
        usageBuckets: [
          {
            ...makeIngest().usageBuckets[0]!,
            bucket: "2026-12-19T10",
            costUsd: 999,
          },
        ],
      }),
      nowMs,
    );
    expect(staleRes.stale).toBe(true);

    const dash = store.queryDashboard(
      { range: "7d", tz: "UTC", quotaDays: 30 },
      nowMs,
    );
    const totalCost = dash.summary.buckets.reduce((sum, b) => sum + b.costUsd, 0);
    expect(totalCost).toBeCloseTo(2.25, 6);
  });

  it("re-buckets UTC hourly data according to requested display timezone (P1-2)", () => {
    const store = openStore();
    // 2026-12-19T18:00Z is Dec 19 in New York (13:00 EST), but Dec 20 in Shanghai (02:00 CST)
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    store.ingest(
      makeIngest({
        seq: 1,
        coverage: {
          sinceUtc: "2026-12-19T00:00:00.000Z",
          untilUtc: "2026-12-19T20:00:00.000Z",
          complete: true,
        },
        usageBuckets: [
          {
            ...makeIngest().usageBuckets[0]!,
            bucket: "2026-12-19T18",
            costUsd: 3.0,
          },
        ],
      }),
      nowMs,
    );

    const ny = store.queryDashboard({ range: "7d", tz: "America/New_York", quotaDays: 30 }, nowMs);
    expect(ny.summary.buckets[0]?.bucket).toBe("2026-12-19");

    const sh = store.queryDashboard({ range: "7d", tz: "Asia/Shanghai", quotaDays: 30 }, nowMs);
    expect(sh.summary.buckets[0]?.bucket).toBe("2026-12-20");

    const widgetSh = store.queryWidget({ tz: "Asia/Shanghai", quotaDays: 30 }, nowMs);
    expect(widgetSh.today.costUsd).toBeCloseTo(3.0, 6);
  });

  it("deduplicates shared storeId and Cursor accountId and cleans stale store associations (P1-3)", () => {
    const store = openStore();
    const t1 = Date.parse("2026-12-19T18:00:00.000Z");
    const t2 = Date.parse("2026-12-19T19:00:00.000Z");

    store.ingest(
      makeIngest({
        machineId: "pc-1",
        seq: 1,
        providers: ["cursor"],
        usageBuckets: [{ ...makeIngest().usageBuckets[0]!, provider: "cursor", costUsd: 4.0 }],
        activityBuckets: [],
        sources: [
          {
            provider: "cursor",
            sourceId: "cursor-acct",
            accountId: "cursor:match@example.com",
            status: "ok",
            sessions: 1,
            scannedFiles: 1,
          },
        ],
      }),
      t1,
    );

    store.ingest(
      makeIngest({
        machineId: "mac-1",
        machineName: "Match Mac",
        seq: 1,
        providers: ["cursor"],
        usageBuckets: [{ ...makeIngest().usageBuckets[0]!, provider: "cursor", costUsd: 4.5 }],
        activityBuckets: [],
        sources: [
          {
            provider: "cursor",
            sourceId: "cursor-acct",
            accountId: "cursor:match@example.com",
            status: "ok",
            sessions: 1,
            scannedFiles: 1,
          },
        ],
      }),
      t2,
    );

    const dash = store.queryDashboard({ range: "7d", tz: "UTC", quotaDays: 30 }, t2);
    // Only the fresher mac-1 entry ($4.5) should count in global summary.
    expect(dash.summary.buckets.reduce((s, b) => s + b.costUsd, 0)).toBeCloseTo(4.5, 6);
    expect(dash.dedupeNotes.length).toBe(1);

    // If mac-1 stops reporting cursor accountId (e.g., signed out), pc-1 is no longer suppressed.
    store.ingest(
      makeIngest({
        machineId: "mac-1",
        machineName: "Match Mac",
        seq: 2,
        providers: ["cursor"],
        usageBuckets: [],
        activityBuckets: [],
        sources: [{ provider: "cursor", sourceId: "cursor-acct", status: "missing", sessions: 0, scannedFiles: 0 }],
      }),
      t2 + 60_000,
    );
    const dashAfter = store.queryDashboard({ range: "7d", tz: "UTC", quotaDays: 30 }, t2 + 60_000);
    expect(dashAfter.summary.buckets.reduce((s, b) => s + b.costUsd, 0)).toBeCloseTo(4.0, 6);
    expect(dashAfter.dedupeNotes).toHaveLength(0);
  });

  it("coordinates leases and detects credit_redeemed quota resets (P1-4)", () => {
    const store = openStore();
    const t0 = Date.parse("2026-12-19T12:00:00.000Z");

    const l1 = store.acquireLease(
      { provider: "codex", accountKey: "me@example.com", machineId: "pc-1", ttlSeconds: 300 },
      t0,
    );
    expect(l1.granted).toBe(true);

    const l2 = store.acquireLease(
      { provider: "codex", accountKey: "me@example.com", machineId: "mac-1", ttlSeconds: 300 },
      t0 + 60_000,
    );
    expect(l2.granted).toBe(false);
    expect(l2.holderMachineId).toBe("pc-1");

    // After lease expires, mac-1 can acquire it.
    const l3 = store.acquireLease(
      { provider: "codex", accountKey: "me@example.com", machineId: "mac-1", ttlSeconds: 300 },
      t0 + 301_000,
    );
    expect(l3.granted).toBe(true);

    // Quota snapshots with credit redemption marker produce credit_redeemed reset.
    const res = store.ingest(
      makeIngest({
        seq: 1,
        quotaSnapshots: [
          {
            provider: "codex",
            accountKey: "me@example.com",
            accountLabel: "me@example.com",
            planLabel: "Plus",
            windowId: "5h",
            windowLabel: "5h",
            durationSeconds: 18000,
            capturedAtMs: t0,
            usedPct: 80,
            remainingPct: 20,
            resetsAtMs: t0 + 10_000_000,
            source: "cli",
          },
          {
            provider: "codex",
            accountKey: "me@example.com",
            accountLabel: "me@example.com",
            planLabel: "Plus",
            windowId: "5h",
            windowLabel: "5h",
            durationSeconds: 18000,
            capturedAtMs: t0 + 10 * 60_000,
            usedPct: 0,
            remainingPct: 100,
            resetsAtMs: t0 + 10_000_000,
            source: "cli",
          },
        ],
        creditRedemptions: [
          { provider: "codex", accountKey: "me@example.com", atMs: t0 + 9 * 60_000 },
        ],
      }),
      t0 + 11 * 60_000,
    );
    expect(res.quotaSnapshotsRecorded).toBe(2);
    expect(res.resetsDetected).toBe(1);

    const history = store.queryQuotaHistory({ days: 7 }, t0 + 12 * 60_000);
    expect(history.series[0]?.mostRecentResetReason).toBe("credit_redeemed");
  });

  it("prunes expired buckets beyond retentionDays (P2-1)", () => {
    const store = openStore();
    const oldMs = Date.parse("2026-01-01T10:00:00.000Z");
    const nowMs = Date.parse("2026-12-19T18:00:00.000Z");

    store.ingest(
      makeIngest({
        seq: 1,
        coverage: {
          sinceUtc: "2026-01-01T00:00:00.000Z",
          untilUtc: "2026-01-01T20:00:00.000Z",
          complete: true,
        },
        usageBuckets: [{ ...makeIngest().usageBuckets[0]!, bucket: "2026-01-01T10" }],
        activityBuckets: [{ ...makeIngest().activityBuckets[0]!, bucket: "2026-01-01T10" }],
      }),
      oldMs,
    );

    const pruned = store.prune(nowMs);
    expect(pruned.usageDeleted).toBe(1);
    expect(pruned.activityDeleted).toBe(1);
  });

  it("preserves retained aggregates when a complete upload reports failed or unreadable sources", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");

    store.ingest(
      makeIngest({
        seq: 1,
        usageBuckets: [{ ...makeIngest().usageBuckets[0]!, costUsd: 5.0, records: 10 }],
        activityBuckets: [{ ...makeIngest().activityBuckets[0]!, calls: 12 }],
        sessionHours: [{ provider: "claude", session: "s-1", hours: ["2026-12-19T17"], attribution: null }],
      }),
      nowMs,
    );

    // Partial scan (status="ok" with unreadable-path warning) must not reduce retained aggregates.
    store.ingest(
      makeIngest({
        seq: 2,
        usageBuckets: [{ ...makeIngest().usageBuckets[0]!, costUsd: 1.0, records: 2 }],
        activityBuckets: [{ ...makeIngest().activityBuckets[0]!, calls: 2 }],
        sessionHours: [],
        sources: [
          {
            provider: "claude",
            sourceId: "store-a",
            status: "ok",
            sessions: 0,
            scannedFiles: 1,
            message: "2 path(s) could not be read; usage may be incomplete.",
          },
        ],
      }),
      nowMs + 60_000,
    );

    // Failed scan must also preserve existing buckets and session hours while updating source status.
    store.ingest(
      makeIngest({
        seq: 3,
        usageBuckets: [],
        activityBuckets: [],
        sessionHours: [],
        sources: [
          {
            provider: "claude",
            sourceId: "store-a",
            status: "failed",
            sessions: 0,
            scannedFiles: 0,
            message: "Permission denied",
          },
        ],
      }),
      nowMs + 120_000,
    );

    const summary = store.queryMachineUsage(
      {
        machineId: "pc-1",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-20T00:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
      },
      nowMs + 120_000,
    );
    expect(summary?.buckets[0]?.costUsd).toBeCloseTo(5.0, 6);
    expect(summary?.buckets[0]?.records).toBe(10);
    expect(summary?.activityBuckets?.[0]?.calls).toBe(12);
    expect(summary?.sources[0]?.status).toBe("failed");
    expect(summary?.sources[0]?.sessions).toBe(1);
  });
});

describe("Hub HTTP server split-token auth & end-to-end client", () => {
  it("enforces separate ingest and read tokens over HTTP", async () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const config = {
      ...loadHubConfig({}, process.cwd()),
      host: "127.0.0.1",
      port: 0,
      ingestToken: "ingest-only-token",
      readToken: "read-only-token",
      corsOrigins: ["http://localhost:5173"],
    };
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    const server = createHubHttpServer({ store, config, now: () => nowMs });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const ingestClient = createHubClient({ baseUrl, token: "ingest-only-token" });
      const readClient = createHubClient({ baseUrl, token: "read-only-token" });

      // Read token cannot ingest
      await expect(readClient.ingest(makeIngest())).rejects.toMatchObject({ code: "auth", status: 401 });
      // Ingest token cannot read dashboard
      await expect(ingestClient.getDashboard()).rejects.toMatchObject({ code: "auth", status: 401 });

      // Proper tokens succeed
      const ing = await ingestClient.ingest(makeIngest());
      expect(ing.accepted).toBe(true);
      expect(ing.usageBucketsReplaced).toBe(1);

      const dash = await readClient.getDashboard({ range: "7d", tz: "UTC" });
      expect(dash.machines).toHaveLength(1);
      expect(dash.summary.buckets).toHaveLength(1);

      const widget = await readClient.getWidget({ tz: "UTC" });
      expect(widget.today.costUsd).toBeCloseTo(0.25, 6);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});
