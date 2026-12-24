import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    expect(staleRes.lastSeq).toBe(2);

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

  it("limits a one-machine dashboard to that machine's projects", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    for (const machineId of ["alpha", "beta"]) {
      const project = { name: machineId, root: null, remote: null, sessions: 1 };
      store.ingest(makeIngest({ machineId, projects: { [`dir:${machineId}`]: project } }), nowMs);
    }

    const one = store.queryDashboard({ range: "7d", tz: "UTC", quotaDays: 30, machineId: "alpha" }, nowMs);
    expect(Object.keys(one.summary.projects ?? {})).toEqual(["dir:alpha"]);

    const all = store.queryDashboard({ range: "7d", tz: "UTC", quotaDays: 30 }, nowMs);
    expect(Object.keys(all.summary.projects ?? {}).sort()).toEqual(["dir:alpha", "dir:beta"]);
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

  it("persists activity token estimates, durationCount, usage speed costs, and mixed legacy pricedCachedInputTokens", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    const baseUsage = makeIngest().usageBuckets[0]!;

    // Hour 10: legacy agent omits pricedCachedInputTokens (SQL NULL) with 500 cached tokens.
    // Hour 11: new agent sends explicit pricedCachedInputTokens: 0 with 200 cached tokens + speed costs.
    // Hour 12: another model has only legacy rows (must keep pricedCachedInputTokens omitted).
    // Hour 13: another model has only explicit-zero rows (must preserve pricedCachedInputTokens: 0).
    const res = store.ingest(
      makeIngest({
        seq: 1,
        usageBuckets: [
          { ...baseUsage, bucket: "2026-12-19T10", model: "mixed-a" },
          {
            ...baseUsage,
            bucket: "2026-12-19T11",
            model: "mixed-a",
            totals: { ...baseUsage.totals, cachedInputTokens: 200 },
            pricedCachedInputTokens: 0,
            fastCostUsd: 0.4,
            ultrafastCostUsd: 0.1,
            speedPremiumUsd: 0.25,
          },
          // Reverse order: new explicit 0 first, legacy NULL second -> same mixed sum (500)
          {
            ...baseUsage,
            bucket: "2026-12-19T10",
            model: "mixed-b",
            totals: { ...baseUsage.totals, cachedInputTokens: 200 },
            pricedCachedInputTokens: 0,
          },
          { ...baseUsage, bucket: "2026-12-19T11", model: "mixed-b" },
          { ...baseUsage, bucket: "2026-12-19T12", model: "legacy-only" },
          {
            ...baseUsage,
            bucket: "2026-12-19T13",
            model: "zero-only",
            pricedCachedInputTokens: 0,
          },
        ],
        activityBuckets: [
          {
            bucket: "2026-12-19T10",
            provider: "claude",
            kind: "tool",
            name: "read_file",
            calls: 4,
            errors: 0,
            durationMs: 600,
            durationCount: 2,
            estInputTokens: 320,
            estOutputTokens: 1800,
          },
          {
            bucket: "2026-12-19T11",
            provider: "claude",
            kind: "tool",
            name: "read_file",
            calls: 2,
            errors: 1,
            durationMs: 400,
            durationCount: 1,
            estInputTokens: 80,
            estOutputTokens: 200,
          },
        ],
      }),
      nowMs,
    );
    expect(res.hubSchemaVersion).toBe(2);

    const daily = store.queryMachineUsage(
      {
        machineId: "pc-1",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-20T00:00:00.000Z",
        resolution: "day",
        timeZone: "UTC",
      },
      nowMs,
    );
    const byModel = new Map(daily?.buckets.map((b) => [b.model, b]));
    expect(byModel.get("mixed-a")).toMatchObject({
      pricedCachedInputTokens: 500,
      fastCostUsd: 0.4,
      ultrafastCostUsd: 0.1,
      speedPremiumUsd: 0.25,
    });
    expect(byModel.get("mixed-b")?.pricedCachedInputTokens).toBe(500);
    expect(byModel.get("legacy-only")?.pricedCachedInputTokens).toBeUndefined();
    expect(byModel.get("zero-only")?.pricedCachedInputTokens).toBe(0);
    expect(daily?.activityBuckets?.[0]).toMatchObject({
      calls: 6,
      errors: 1,
      durationMs: 1000,
      durationCount: 3,
      estInputTokens: 400,
      estOutputTokens: 2000,
    });
  });

  it("preserves negative and cancelling speedPremiumUsd and applies legacy durationCount fallback", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    const baseUsage = makeIngest().usageBuckets[0]!;

    store.ingest(
      makeIngest({
        seq: 1,
        usageBuckets: [
          { ...baseUsage, bucket: "2026-12-19T10", model: "neg-only", speedPremiumUsd: -0.15 },
          { ...baseUsage, bucket: "2026-12-19T10", model: "cancel", speedPremiumUsd: 0.25 },
          { ...baseUsage, bucket: "2026-12-19T11", model: "cancel", speedPremiumUsd: -0.25 },
          { ...baseUsage, bucket: "2026-12-19T10", model: "net-neg", speedPremiumUsd: 0.1 },
          { ...baseUsage, bucket: "2026-12-19T11", model: "net-neg", speedPremiumUsd: -0.35 },
        ],
        activityBuckets: [
          // Legacy row (durationCount omitted, durationMs > 0 -> fallback calls = 4) + new row (durationCount = 2)
          { bucket: "2026-12-19T10", provider: "claude", kind: "tool", name: "mixed-a", calls: 4, errors: 0, durationMs: 400 },
          { bucket: "2026-12-19T11", provider: "claude", kind: "tool", name: "mixed-a", calls: 3, errors: 0, durationMs: 600, durationCount: 2 },
          // Reverse order: new first, legacy second
          { bucket: "2026-12-19T10", provider: "claude", kind: "tool", name: "mixed-b", calls: 3, errors: 0, durationMs: 600, durationCount: 2 },
          { bucket: "2026-12-19T11", provider: "claude", kind: "tool", name: "mixed-b", calls: 4, errors: 0, durationMs: 400 },
          // Legacy row with durationMs = 0 contributes 0 to durationCount when merged with a timed row
          { bucket: "2026-12-19T10", provider: "claude", kind: "tool", name: "untimed-legacy", calls: 5, errors: 0, durationMs: 0 },
          { bucket: "2026-12-19T11", provider: "claude", kind: "tool", name: "untimed-legacy", calls: 2, errors: 0, durationMs: 200, durationCount: 1 },
          // Legacy-only stays undefined when all legacy rows are uniformly timed
          { bucket: "2026-12-19T10", provider: "claude", kind: "tool", name: "legacy-only", calls: 4, errors: 0, durationMs: 400 },
          // Two legacy rows (timed + untimed) preserve 4 timed calls instead of inflating to 9
          { bucket: "2026-12-19T10", provider: "claude", kind: "tool", name: "legacy-mixed", calls: 4, errors: 0, durationMs: 400 },
          { bucket: "2026-12-19T11", provider: "claude", kind: "tool", name: "legacy-mixed", calls: 5, errors: 0, durationMs: 0 },
          // All 6 permutations of timed-legacy (4 calls, 400ms) + untimed-legacy (5 calls, 0ms) + modern (2 calls, 200ms, durationCount: 2) -> durationCount = 6
          ...[
            ["t-u-m", ["t", "u", "m"]],
            ["t-m-u", ["t", "m", "u"]],
            ["u-t-m", ["u", "t", "m"]],
            ["u-m-t", ["u", "m", "t"]],
            ["m-t-u", ["m", "t", "u"]],
            ["m-u-t", ["m", "u", "t"]],
          ].flatMap(([name, order]) =>
            (order as string[]).map((kind, idx) => {
              const bucket = `2026-12-19T${String(10 + idx).padStart(2, "0")}`;
              if (kind === "t") return { bucket, provider: "claude" as const, kind: "tool" as const, name: `tri-${name}`, calls: 4, errors: 0, durationMs: 400 };
              if (kind === "u") return { bucket, provider: "claude" as const, kind: "tool" as const, name: `tri-${name}`, calls: 5, errors: 0, durationMs: 0 };
              return { bucket, provider: "claude" as const, kind: "tool" as const, name: `tri-${name}`, calls: 2, errors: 0, durationMs: 200, durationCount: 2 };
            }),
          ),
        ],
      }),
      nowMs,
    );

    const daily = store.queryMachineUsage(
      {
        machineId: "pc-1",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-20T00:00:00.000Z",
        resolution: "day",
        timeZone: "UTC",
      },
      nowMs,
    );
    const byModel = new Map(daily?.buckets.map((b) => [b.model, b]));
    expect(byModel.get("neg-only")?.speedPremiumUsd).toBeCloseTo(-0.15, 6);
    expect(byModel.get("cancel")?.speedPremiumUsd).toBeUndefined();
    expect(byModel.get("net-neg")?.speedPremiumUsd).toBeCloseTo(-0.25, 6);

    const byAct = new Map(daily?.activityBuckets?.map((a) => [a.name, a]));
    expect(byAct.get("mixed-a")).toMatchObject({ calls: 7, durationMs: 1000, durationCount: 6 });
    expect(byAct.get("mixed-b")).toMatchObject({ calls: 7, durationMs: 1000, durationCount: 6 });
    expect(byAct.get("untimed-legacy")).toMatchObject({ calls: 7, durationMs: 200, durationCount: 1 });
    expect(byAct.get("legacy-only")?.durationCount).toBeUndefined();
    expect(byAct.get("legacy-mixed")).toMatchObject({ calls: 9, durationMs: 400, durationCount: 4 });
    for (const perm of ["t-u-m", "t-m-u", "u-t-m", "u-m-t", "m-t-u", "m-u-t"]) {
      expect(byAct.get(`tri-${perm}`)).toMatchObject({ calls: 11, durationMs: 600, durationCount: 6 });
    }
  });

  it("migrates a legacy SQLite schema without losing NULL priced_cached_input_tokens", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tt-hub-migrate-"));
    const dbPath = NodePath.join(dir, "legacy.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE machines (
          machine_id TEXT PRIMARY KEY,
          machine_name TEXT NOT NULL,
          platform TEXT,
          agent_version TEXT,
          reported_time_zone TEXT,
          last_seen_ms INTEGER NOT NULL,
          last_seq INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE usage_buckets (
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
          PRIMARY KEY (machine_id, provider, bucket_utc, model, project, agent)
        );
        CREATE TABLE activity_buckets (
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
          PRIMARY KEY (machine_id, provider, bucket_utc, project, agent, kind, namespace, name)
        );
        INSERT INTO machines VALUES ('pc-1', 'Old PC', 'win32', '0.3.0', 'UTC', 1797700000000, 1);
        INSERT INTO usage_buckets VALUES (
          'pc-1', 'claude', '2026-12-19T10', ${Date.parse("2026-12-19T10:00:00.000Z")},
          'claude-sonnet-4-5', '', '', 1000, 500, 0, 200, 0, 0.25, 0.1, 0.05, 0, 0.1, 0.05, 3, 0, 0
        );
        INSERT INTO activity_buckets VALUES (
          'pc-1', 'claude', '2026-12-19T10', ${Date.parse("2026-12-19T10:00:00.000Z")},
          '', '', 'tool', '', 'read_file', 4, 0, 200
        );
      `);
      legacy.close();

      const store = new HubStore({ dbPath });
      stores.push(store);
      const summary = store.queryMachineUsage(
        {
          machineId: "pc-1",
          since: "2026-12-19T00:00:00.000Z",
          until: "2026-12-20T00:00:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
        },
        Date.parse("2026-12-19T20:00:00.000Z"),
      );
      expect(summary?.buckets[0]?.pricedCachedInputTokens).toBeUndefined();
      expect(summary?.activityBuckets?.[0]?.durationCount).toBeUndefined();
      expect(summary?.activityBuckets?.[0]?.estInputTokens).toBeUndefined();
    } finally {
      while (stores.length > 0) stores.pop()?.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enriches verified aggregates non-destructively when coverage.complete is false", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    const baseUsage = makeIngest().usageBuckets[0]!;
    const baseAct = makeIngest().activityBuckets[0]!;

    // Initial legacy data across hours 10, 11, 12 (hour 13 is empty).
    store.ingest(
      makeIngest({
        seq: 1,
        usageBuckets: [
          { ...baseUsage, bucket: "2026-12-19T10", records: 4, costUsd: 1.0 },
          { ...baseUsage, bucket: "2026-12-19T11", records: 6, costUsd: 2.0 },
          { ...baseUsage, bucket: "2026-12-19T12", records: 5, costUsd: 1.5 },
        ],
        activityBuckets: [
          { ...baseAct, bucket: "2026-12-19T10", calls: 5, errors: 1, durationMs: 300 },
          { ...baseAct, bucket: "2026-12-19T11", calls: 8, errors: 0, durationMs: 400 },
        ],
      }),
      nowMs,
    );

    // Non-destructive backfill (coverage.complete = false):
    // - Hour 10: matching key & totals -> enriches parity columns in place
    // - Hour 11: pruned local transcripts (smaller records/calls) -> MUST NOT reduce existing totals
    // - Hour 12: changed attribution (project set) -> MUST NOT insert duplicate row for already-populated hour
    // - Hour 13: empty hour -> inserts normally
    // - Also sends sessionHours (inserted via INSERT OR IGNORE) without clobbering machine_sources
    store.ingest(
      makeIngest({
        seq: 2,
        coverage: {
          sinceUtc: "2026-12-19T00:00:00.000Z",
          untilUtc: "2026-12-19T20:00:00.000Z",
          complete: false,
        },
        usageBuckets: [
          {
            ...baseUsage,
            bucket: "2026-12-19T10",
            records: 4,
            costUsd: 1.0,
            pricedCachedInputTokens: 450,
            speedPremiumUsd: 0.2,
          },
          {
            ...baseUsage,
            bucket: "2026-12-19T11",
            records: 2,
            costUsd: 0.5,
            pricedCachedInputTokens: 100,
          },
          {
            ...baseUsage,
            bucket: "2026-12-19T12",
            project: "git:new-attr",
            records: 5,
            costUsd: 1.5,
            pricedCachedInputTokens: 500,
          },
          {
            ...baseUsage,
            bucket: "2026-12-19T13",
            records: 3,
            costUsd: 0.75,
            pricedCachedInputTokens: 300,
          },
        ],
        activityBuckets: [
          {
            ...baseAct,
            bucket: "2026-12-19T10",
            calls: 5,
            errors: 1,
            durationMs: 300,
            durationCount: 3,
            estInputTokens: 250,
            estOutputTokens: 900,
          },
          {
            ...baseAct,
            bucket: "2026-12-19T11",
            calls: 3,
            errors: 0,
            durationMs: 100,
            estInputTokens: 99,
          },
          {
            ...baseAct,
            bucket: "2026-12-19T13",
            calls: 2,
            errors: 0,
            estInputTokens: 120,
          },
        ],
        sessionHours: [
          { provider: "claude", session: "hist-1", hours: ["2026-12-19T10", "2026-12-19T13"], attribution: null },
        ],
        sources: [
          { provider: "claude", sourceId: "store-a", status: "ok", sessions: 0, scannedFiles: 0 },
        ],
      }),
      nowMs + 60_000,
    );

    const summary = store.queryMachineUsage(
      {
        machineId: "pc-1",
        since: "2026-12-19T00:00:00.000Z",
        until: "2026-12-20T00:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
      },
      nowMs + 60_000,
    );

    const h10 = summary?.buckets.filter((b) => b.bucket === "2026-12-19T10") ?? [];
    const h11 = summary?.buckets.filter((b) => b.bucket === "2026-12-19T11") ?? [];
    const h12 = summary?.buckets.filter((b) => b.bucket === "2026-12-19T12") ?? [];
    const h13 = summary?.buckets.filter((b) => b.bucket === "2026-12-19T13") ?? [];

    expect(h10).toHaveLength(1);
    expect(h10[0]).toMatchObject({ costUsd: 1.0, records: 4, pricedCachedInputTokens: 450, speedPremiumUsd: 0.2 });

    expect(h11).toHaveLength(1);
    expect(h11[0]).toMatchObject({ costUsd: 2.0, records: 6 });
    expect(h11[0]?.pricedCachedInputTokens).toBeUndefined();

    expect(h12).toHaveLength(1);
    expect(h12[0]).toMatchObject({ costUsd: 1.5, records: 5 });

    expect(h13).toHaveLength(1);
    expect(h13[0]).toMatchObject({ costUsd: 0.75, records: 3, pricedCachedInputTokens: 300 });

    const a10 = summary?.activityBuckets?.find((a) => a.bucket === "2026-12-19T10");
    const a11 = summary?.activityBuckets?.find((a) => a.bucket === "2026-12-19T11");
    const a13 = summary?.activityBuckets?.find((a) => a.bucket === "2026-12-19T13");
    expect(a10).toMatchObject({ calls: 5, durationCount: 3, estInputTokens: 250, estOutputTokens: 900 });
    expect(a11).toMatchObject({ calls: 8 });
    expect(a11?.estInputTokens).toBeUndefined();
    expect(a13).toMatchObject({ calls: 2, estInputTokens: 120 });

    // machine_sources was NOT overwritten by historical chunk
    expect(summary?.sources[0]?.scannedFiles).toBe(3);
    expect(summary?.sources[0]?.sessions).toBe(1);
  });

  it("skips incomplete providers completely on coverage.complete=false so empty hours are not polluted", () => {
    const store = openStore();
    const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
    store.ingest(makeIngest({ seq: 1 }), nowMs);
    store.ingest(
      makeIngest({
        seq: 2,
        coverage: {
          sinceUtc: "2026-12-18T00:00:00.000Z",
          untilUtc: "2026-12-19T00:00:00.000Z",
          complete: false,
        },
        usageBuckets: [{ ...makeIngest().usageBuckets[0]!, bucket: "2026-12-18T10", costUsd: 0.5 }],
        sources: [
          {
            provider: "claude",
            sourceId: "store-a",
            status: "ok",
            sessions: 1,
            scannedFiles: 1,
            message: "1 path(s) could not be read; usage may be incomplete.",
          },
        ],
      }),
      nowMs + 60_000,
    );
    const prev = store.queryMachineUsage(
      {
        machineId: "pc-1",
        since: "2026-12-18T00:00:00.000Z",
        until: "2026-12-19T00:00:00.000Z",
        resolution: "hour",
        timeZone: "UTC",
      },
      nowMs + 60_000,
    );
    expect(prev?.buckets).toEqual([]);
  });
});

describe("Usage reported by several machines", () => {
  const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
  const T17 = "2026-12-19T17";

  interface Work {
    readonly hour?: string;
    readonly session?: string;
    readonly project?: string;
    readonly tokens?: number;
    readonly calls?: number;
  }

  /** One upload of a machine's whole Codex folder; `storeId` is what the plugin derives from old file names. */
  function upload(machineId: string, seq: number, work: readonly Work[], extra: Partial<IngestPayload> = {}) {
    const usage = work.filter((w) => w.tokens !== undefined);
    const sum = new Map<string, number>();
    const at = (w: Work) => `${w.hour ?? T17}|${w.project ?? "dir:demo"}`;
    for (const w of usage) sum.set(at(w), (sum.get(at(w)) ?? 0) + w.tokens!);
    const sessions = new Map<string, Work & { hours: Set<string> }>();
    for (const w of usage) {
      if (!w.session) continue;
      const held = sessions.get(w.session) ?? { ...w, hours: new Set<string>() };
      held.hours.add(w.hour ?? T17);
      sessions.set(w.session, held);
    }
    const template = makeIngest().usageBuckets[0]!;
    return makeIngest({
      machineId,
      seq,
      coverage: { sinceUtc: "2026-12-10T00:00:00.000Z", untilUtc: "2026-12-19T20:00:00.000Z", complete: true },
      providers: ["codex"],
      usageBuckets: [...sum].map(([key, tokens]) => ({
        ...template,
        provider: "codex" as const,
        bucket: key.split("|")[0]!,
        project: key.split("|")[1]!,
        totals: { uncachedInputTokens: tokens, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        costUsd: tokens / 1000,
      })),
      activityBuckets: work
        .filter((w) => w.calls !== undefined)
        .map((w) => ({
          bucket: w.hour ?? T17,
          provider: "codex" as const,
          project: w.project ?? "dir:demo",
          kind: "tool" as const,
          name: "shell",
          calls: w.calls!,
          errors: 0,
        })),
      sessionHours: [...sessions].map(([session, w]) => ({
        provider: "codex" as const,
        session: session.padEnd(32, "0"),
        hours: [...w.hours],
        attribution: { project: w.project ?? "dir:demo", agent: null, inherited: false },
      })),
      sources: [{ provider: "codex", sourceId: "codex", storeId: "same-old-files", status: "ok", sessions: sessions.size, scannedFiles: 1 }],
      ...extra,
    });
  }

  function totals(store: HubStore) {
    const dash = store.queryDashboard({ range: "7d", tz: "UTC", quotaDays: 30 }, nowMs);
    const widget = store.queryWidget({ tz: "UTC", quotaDays: 30 }, nowMs);
    const tokens = dash.summary.buckets.reduce((sum, b) => sum + b.totals.uncachedInputTokens, 0);
    const calls = (dash.summary.activityBuckets ?? []).reduce((sum, a) => sum + a.calls, 0);
    expect(widget.last7d.totalTokens).toBe(tokens);
    expect(widget.activityLast7d.totalCalls).toBe(calls);
    return { tokens, calls, sessions: dash.summary.sources.find((s) => s.provider === "codex")?.sessions, notes: dash.dedupeNotes.length };
  }

  function count(...uploads: IngestPayload[]) {
    const store = new HubStore({ dbPath: ":memory:" });
    try {
      for (const payload of uploads) store.ingest(payload, nowMs);
      return totals(store);
    } finally {
      store.close();
    }
  }

  it("keeps each machine's own sessions next to history they share, whatever the upload order", () => {
    const old = { hour: "2026-12-15T10", session: "aa", tokens: 32, calls: 2 };
    const alpha = [old, { session: "bb", tokens: 100, calls: 1 }];
    const beta = [old, { session: "cc", tokens: 200, calls: 1 }];
    const store = new HubStore({ dbPath: ":memory:" });
    try {
      store.ingest(upload("alpha", 1, alpha), nowMs);
      for (const seq of [1, 2, 3]) {
        store.ingest(upload("beta", seq, beta), nowMs + seq * 2000);
        expect(totals(store)).toEqual({ tokens: 332, calls: 4, sessions: 3, notes: 1 });
        store.ingest(upload("alpha", seq + 1, alpha), nowMs + seq * 2000 + 1000);
        expect(totals(store)).toEqual({ tokens: 332, calls: 4, sessions: 3, notes: 1 });
      }
    } finally {
      store.close();
    }
  });

  it("counts one folder read by two machines once, also when one of them scanned earlier", () => {
    const early = upload("windows", 1, [{ session: "aa", tokens: 100, calls: 1 }]);
    const late = upload("wsl", 1, [{ session: "aa", tokens: 400, calls: 3 }, { session: "bb", tokens: 50, calls: 1 }]);
    const expected = { tokens: 450, sessions: 2, notes: 1 };
    expect(count(early, late)).toMatchObject(expected);
    expect(count(late, early)).toMatchObject(expected);
  });

  it("splits shared and unique sessions of one hour by project", () => {
    const shared = { session: "aa", project: "dir:shared", tokens: 1000 };
    expect(
      count(
        upload("alpha", 1, [shared, { session: "bb", project: "dir:one", tokens: 100 }]),
        upload("beta", 1, [shared, { session: "cc", project: "dir:two", tokens: 200 }]),
      ).tokens,
    ).toBe(1300);
  });

  it("keeps the newest copy of a session when an older copy sits beside other work", () => {
    expect(
      count(
        upload("alpha", 1, [{ session: "aa", tokens: 100 }, { session: "bb", project: "dir:other", tokens: 20 }]),
        upload("beta", 1, [{ session: "aa", tokens: 150 }]),
        upload("gamma", 1, [{ session: "aa", tokens: 200 }]),
      ).tokens,
    ).toBe(220);
  });

  it("matches a tool call in an hour without usage through the session's neighbouring hour", () => {
    const before = { hour: "2026-12-19T16", tokens: 10 };
    expect(
      count(
        upload("windows", 1, [{ ...before, session: "aa" }, { calls: 1 }]),
        upload("wsl", 1, [{ ...before, session: "aa" }, { calls: 2 }]),
      ).calls,
    ).toBe(2);
    expect(
      count(
        upload("alpha", 1, [{ ...before, session: "aa" }, { calls: 1 }]),
        upload("beta", 1, [{ ...before, session: "bb" }, { calls: 2 }]),
      ).calls,
    ).toBe(3);
  });

  it("reports each session's tokens and first record per bucket, and leaves them out where unknown", async () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const config = { ...loadHubConfig({}, process.cwd()), port: 0 };
    const server = createHubHttpServer({ store, config, now: () => nowMs });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const sent = (seq: number, hours: ReadonlyArray<[hour: string, tokens: number, firstAtMs: number]>, complete = true) => {
      const payload = upload("alpha", seq, hours.map(([hour, tokens]) => ({ hour, session: "aa", tokens })));
      return {
        ...payload,
        coverage: { ...payload.coverage, complete },
        sessionHours: payload.sessionHours!.map((s) => ({
          ...s,
          attribution: { project: "dir:demo", agent: "source:cli", inherited: false },
          tokens: hours.map(([, tokens]) => tokens),
          firstAtMs: hours.map(([, , at]) => at),
        })),
      };
    };
    // Read without the client: the installed plugin's schema may not know the newer fields yet.
    const presence = async (resolution: "hour" | "day", asked = "true") => {
      const query = new URLSearchParams({
        machineId: "alpha",
        since: "2026-12-18T00:00:00.000Z",
        until: "2026-12-20T00:00:00.000Z",
        resolution,
        timeZone: "UTC",
        sessionPresence: asked,
      });
      const res = await fetch(`http://127.0.0.1:${address.port}/api/v1/usage-summary?${query}`);
      return ((await res.json()) as { sessionPresence?: unknown }).sessionPresence;
    };
    const session = {
      provider: "codex",
      sessionId: "aa".padEnd(32, "0"),
      attribution: { project: "dir:demo", agent: null, inherited: false },
    };
    try {
      store.ingest(sent(1, [["2026-12-19T10", 5, 1000], ["2026-12-19T11", 7, 2000]]), nowMs);
      expect(await presence("day", "false")).toBeUndefined();
      expect(await presence("day")).toEqual([{ ...session, buckets: ["2026-12-19"], tokens: [12], firstAtMs: [1000] }]);

      store.ingest(sent(2, [["2026-12-18T10", 3, 500], ["2026-12-19T10", 99, 1]], false), nowMs);
      expect(await presence("hour")).toEqual([
        {
          ...session,
          buckets: ["2026-12-18T10", "2026-12-19T10", "2026-12-19T11"],
          tokens: [3, 5, 7],
          firstAtMs: [500, 1000, 2000],
        },
      ]);

      store.ingest(upload("alpha", 3, [{ hour: "2026-12-19T10", session: "aa", tokens: 5 }]), nowMs);
      expect(await presence("day")).toEqual([
        { ...session, buckets: ["2026-12-19"] },
      ]);

      store.ingest(sent(4, [["2026-12-19T10", 5, 1000], ["2026-12-19T11", 7, 2000]], false), nowMs);
      expect(await presence("hour")).toEqual([
        { ...session, buckets: ["2026-12-19T10", "2026-12-19T11"] },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("reports each session's tool calls per bucket, and leaves them all out while an hour names no sessions", () => {
    const store = new HubStore({ dbPath: ":memory:" });
    type Calls = readonly [hour: string, session: string, calls: number, results: number, firstAtMs: number];
    const sent = (seq: number, work: readonly Calls[], coverage: Partial<IngestPayload["coverage"]> = {}, isNamed = true) => {
      const payload = upload("alpha", seq, [
        { hour: "2026-12-19T09", session: "aa", tokens: 5 },
        ...work.map(([hour, , calls]) => ({ hour, calls })),
      ]);
      return {
        ...payload,
        coverage: { ...payload.coverage, ...coverage },
        ...(isNamed
          ? {
              toolHours: work.map(([hour, session, calls, results, firstAtMs]) => ({
                provider: "codex" as const,
                session,
                hours: [hour],
                calls: [calls],
                results: [results],
                firstAtMs: [firstAtMs],
                attribution: { project: "dir:demo", agent: "source:cli", inherited: false },
              })),
            }
          : {}),
      };
    };
    const read = (resolution: "hour" | "day", sessionPresence = true) =>
      store.queryMachineUsage(
        {
          machineId: "alpha",
          since: "2026-12-18T00:00:00.000Z",
          until: "2026-12-20T00:00:00.000Z",
          resolution,
          timeZone: "UTC",
          sessionPresence,
        },
        nowMs,
      )!;
    const session = {
      provider: "codex",
      sessionId: "tools-only",
      attribution: { project: "dir:demo", agent: null, inherited: false },
    } as const;
    try {
      store.ingest(sent(1, [["2026-12-19T10", "tools-only", 2, 30, 1000], ["2026-12-19T11", "tools-only", 1, 5, 2000]]), nowMs);
      expect(read("day", false).toolPresence).toBeUndefined();
      expect(read("day").toolPresence).toEqual([
        { ...session, buckets: ["2026-12-19"], calls: [3], results: [35], firstAtMs: [1000] },
      ]);
      expect(read("day").sources[0]?.sessions).toBe(1);

      store.ingest(sent(2, [["2026-12-19T10", "other", 9, 9, 1], ["2026-12-19T12", "tools-only", 4, 0, 3000]], { complete: false }), nowMs);
      expect(read("hour").toolPresence).toEqual([
        {
          ...session,
          buckets: ["2026-12-19T10", "2026-12-19T11", "2026-12-19T12"],
          calls: [2, 1, 4],
          results: [30, 5, 0],
          firstAtMs: [1000, 2000, 3000],
        },
      ]);

      store.ingest(sent(3, [["2026-12-19T10", "tools-only", 2, 30, 1000]], {}, false), nowMs);
      expect(read("day").activityBuckets).toHaveLength(1);
      expect(read("day").toolPresence).toBeUndefined();

      store.ingest(sent(4, [["2026-12-19T10", "tools-only", 2, 30, 1000]], { complete: false, relabel: true }), nowMs);
      expect(read("day").toolPresence).toEqual([
        { ...session, buckets: ["2026-12-19"], calls: [2], results: [30], firstAtMs: [1000] },
      ]);

      store.ingest(sent(5, [["2026-12-19T10", "renamed", 2, 30, 1000]], { complete: false, relabel: true }), nowMs);
      expect(read("day").toolPresence?.map((s) => s.sessionId)).toEqual(["renamed"]);

      store.ingest(sent(6, []), nowMs);
      expect(read("day").toolPresence).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("without session hours drops only an identical copy, and never usage a later backfill left unnamed", () => {
    const legacy = (id: string, tokens: number) => upload(id, 1, [{ tokens }], { sessionHours: undefined });
    expect(count(legacy("windows", 100), legacy("wsl", 100)).tokens).toBe(100);
    expect(count(legacy("alpha", 100), legacy("beta", 200)).tokens).toBe(300);

    const kept = { session: "aa", tokens: 100 };
    const lost = { session: "bb", project: "dir:gone", tokens: 200 };
    const backfill = upload("alpha", 2, [kept]);
    expect(
      count(
        upload("alpha", 1, [kept, lost], { sessionHours: undefined }),
        { ...backfill, coverage: { ...backfill.coverage, complete: false } },
        upload("beta", 1, [kept, { session: "cc", tokens: 50 }]),
      ).tokens,
    ).toBe(350);
  });
});

describe("Usage sources", () => {
  const nowMs = Date.parse("2026-12-19T20:00:00.000Z");
  const hour = "2026-12-19T17";
  const window = {
    since: "2026-12-19T00:00:00.000Z",
    until: "2026-12-20T00:00:00.000Z",
    resolution: "day" as const,
    timeZone: "UTC",
  };

  /** One session per agent field, each with its own cost. */
  function labelled(machineId: string, sessions: ReadonlyArray<{ id: string; agent?: string; cost: number }>): IngestPayload {
    const template = makeIngest();
    const byAgent = Map.groupBy(sessions, (s) => s.agent);
    return makeIngest({
      machineId,
      usageBuckets: [...byAgent].map(([agent, held]) => ({
        ...template.usageBuckets[0]!,
        ...(agent ? { agent } : {}),
        project: "dir:demo",
        costUsd: held.reduce((sum, s) => sum + s.cost, 0),
      })),
      activityBuckets: [...byAgent.keys()].map((agent) => ({
        ...template.activityBuckets[0]!,
        ...(agent ? { agent } : {}),
        project: "dir:demo",
      })),
      sessionHours: sessions.map((s) => ({
        provider: "claude",
        session: s.id.padEnd(32, "0"),
        hours: [hour],
        attribution: { project: "dir:demo", agent: s.agent ?? null, inherited: false },
      })),
      agents: { "ag-1": { title: "Agent", provider: "claude", project: "dir:demo", workspace: null, parentId: null, archived: false } },
    });
  }

  it("splits cost by harness and source, and keeps source entries out of the agent list", async () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const config = { ...loadHubConfig({}, process.cwd()), port: 0 };
    const server = createHubHttpServer({ store, config, now: () => nowMs });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    try {
      const client = createHubClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      const shared = { id: "both", agent: "source:t3-code", cost: 8 };
      await client.ingest(labelled("pc-1", [
        { id: "a", agent: "ag-1", cost: 1 },
        { id: "b", agent: "source:paseo", cost: 2 },
        { id: "c", agent: "source:cli", cost: 4 },
        shared,
        { id: "d", cost: 16 },
      ]));
      await client.ingest(labelled("pc-2", [shared, { id: "e", agent: "source:desktop", cost: 32 }]));

      const bySource = (overview: Awaited<ReturnType<typeof client.getUsageOverview>>) =>
        Object.fromEntries(overview.buckets.map((b) => [`${b.bucket} ${b.provider} ${b.source}`, b.costUsd]));
      const all = await client.getUsageOverview(window);
      expect(bySource(all)).toEqual({
        "2026-12-19 claude paseo": 3,
        "2026-12-19 claude cli": 4,
        "2026-12-19 claude t3-code": 8,
        "2026-12-19 claude unidentified": 16,
        "2026-12-19 claude desktop": 32,
      });
      expect(all.buckets.find((b) => b.source === "paseo")?.tokens).toBe(4000);
      expect(bySource(await client.getUsageOverview({ ...window, machineId: "pc-2" }))).toEqual({
        "2026-12-19 claude t3-code": 8,
        "2026-12-19 claude desktop": 32,
      });

      const screen = await client.getUsageSummary({ ...window, machineId: "pc-1" });
      expect(screen.buckets.map((b) => [b.agent, b.costUsd])).toEqual([["ag-1", 1], [undefined, 30]]);
      expect((screen.activityBuckets ?? []).map((b) => [b.agent, b.calls])).toEqual([["ag-1", 5], [undefined, 20]]);
      expect(Object.keys(screen.agents ?? {})).toEqual(["ag-1"]);
      expect(screen.outsideSessions).toBe(4);
      const dashboard = await client.getDashboard({ range: "7d", tz: "UTC" });
      expect(dashboard.summary.buckets.map((b) => b.agent).sort()).toEqual(["ag-1", undefined]);
      expect(dashboard.summary.buckets.reduce((sum, b) => sum + b.costUsd, 0)).toBe(63);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("relabels stored hours without lowering anything they hold", () => {
    const store = new HubStore({ dbPath: ":memory:" });
    const coverage = { sinceUtc: "2026-12-19T00:00:00.000Z", untilUtc: "2026-12-19T20:00:00.000Z" };
    const template = makeIngest().usageBuckets[0]!;
    const rows = (...held: ReadonlyArray<[hour: string, records: number, project: string, agent?: string]>) =>
      held.map(([hourOfDay, records, project, agent]) => ({
        ...template,
        bucket: `2026-12-19T${hourOfDay}`,
        records,
        costUsd: records,
        project,
        ...(agent ? { agent } : {}),
      }));
    const shown = () =>
      store
        .queryUsageOverview({ ...window, resolution: "hour" }, nowMs)
        .buckets.map((b) => [b.bucket.slice(-2), b.source, b.costUsd]);
    try {
      store.ingest(
        makeIngest({
          coverage: { ...coverage, complete: true },
          activityBuckets: [],
          usageBuckets: rows(
            ["10", 4, "dir:demo"],
            ["11", 4, "dir:demo"],
            ["12", 4, "dir:gone"],
            ["13", 4, "dir:demo", "ag-old"],
            ["14", 4, "dir:demo"],
            ["16", 4, "dir:demo", "source:cli"],
            ["17", 4, "dir:demo", "source:cli"],
          ),
        }),
        nowMs,
      );
      const relabel = (seq: number) =>
        store.ingest(
          makeIngest({
            seq,
            coverage: { ...coverage, complete: false, relabel: true },
            activityBuckets: [],
            usageBuckets: rows(
              ["10", 1, "dir:demo"],
              ["10", 3, "dir:demo", "source:cli"],
              ["11", 3, "dir:demo", "source:cli"],
              ["12", 4, "dir:other", "source:cli"],
              ["13", 4, "dir:demo", "source:paseo"],
              ["15", 2, "dir:demo", "source:cli"],
              ["16", 4, "dir:demo"],
              ["17", 4, "dir:demo", "source:paseo"],
            ),
          }),
          nowMs,
        );
      const expected = [
        ["10", "unidentified", 1],
        ["10", "cli", 3],
        ["11", "unidentified", 4],
        ["12", "unidentified", 4],
        ["13", "paseo", 4],
        ["14", "unidentified", 4],
        ["15", "cli", 2],
        ["16", "cli", 4],
        ["17", "paseo", 4],
      ];
      expect(relabel(2).hoursKept).toBe(5);
      expect(shown()).toEqual(expected);
      expect(relabel(3).hoursKept).toBe(5);
      expect(shown()).toEqual(expected);
      const screen = store.queryMachineUsage({ ...window, machineId: "pc-1" }, nowMs);
      expect(screen?.buckets.some((b) => b.agent === "ag-old")).toBe(true);
    } finally {
      store.close();
    }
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

  it("strips credentials from uploaded project remotes and legacy encoded keys across tables", () => {
    const store = new HubStore({ dbPath: ":memory:", retentionDays: 180 });
    try {
      const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
      const dirtyKey = "git:git/examplepass%40github.com%3aacme/demo";
      const cleanKey = "git:github.com/acme/demo";
      store.ingest(
        makeIngest({
          usageBuckets: [
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              model: "claude-opus-4-6",
              project: dirtyKey,
              agent: "agt-1",
              totals: {
                uncachedInputTokens: 100,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 50,
                reasoningTokens: 0,
              },
              costUsd: 0.25,
              categoryCostUsd: { input: 0.1, cacheRead: 0, cacheWrite: 0, output: 0.15 },
              cacheSavingsUsd: 0,
              records: 1,
              unpricedRecords: 0,
            },
          ],
          activityBuckets: [
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              kind: "tool",
              name: "read_file",
              project: dirtyKey,
              agent: "agt-1",
              calls: 2,
              errors: 0,
            },
          ],
          projects: {
            [dirtyKey]: {
              name: "demo",
              root: null,
              remote: "https://alice:ghp_secret@github.com/acme/demo.git?token=1",
              sessions: 1,
            },
          },
          sessionHours: [
            {
              provider: "claude",
              session: "sess-1",
              hours: ["2026-12-19T17"],
              attribution: { project: dirtyKey, agent: "agt-1", inherited: false },
            },
          ],
          agents: {
            "agt-1": {
              title: "Demo agent",
              provider: "claude",
              project: dirtyKey,
              workspace: null,
              parentId: null,
              archived: false,
            },
          },
        }),
        nowMs,
      );
      const usage = store.queryMachineUsage(
        {
          machineId: "pc-1",
          since: "2026-12-19T00:00:00.000Z",
          until: "2026-12-21T00:00:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
        },
        nowMs,
      );
      expect(usage?.projects?.[cleanKey]?.remote).toBe("https://github.com/acme/demo.git");
      expect(usage?.projects?.[cleanKey]?.sessions).toBe(1);
      expect(usage?.projects?.[dirtyKey]).toBeUndefined();
      expect(usage?.buckets[0]?.project).toBe(cleanKey);
      expect(usage?.activityBuckets?.[0]?.project).toBe(cleanKey);
      expect(usage?.agents?.["agt-1"]?.project).toBe(cleanKey);
    } finally {
      store.close();
    }
  });

  it("aggregates colliding dirty and clean project keys within one ingest payload instead of overwriting", () => {
    const store = new HubStore({ dbPath: ":memory:", retentionDays: 180 });
    try {
      const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
      const dirtyKey = "git:git/examplepass%40github.com%3aacme/demo";
      const cleanKey = "git:github.com/acme/demo";
      store.ingest(
        makeIngest({
          usageBuckets: [
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              model: "claude-opus-4-6",
              project: dirtyKey,
              agent: "agt-1",
              totals: {
                uncachedInputTokens: 100,
                cachedInputTokens: 40,
                cacheCreationTokens: 10,
                outputTokens: 50,
                reasoningTokens: 5,
              },
              costUsd: 0.25,
              categoryCostUsd: { input: 0.1, cacheRead: 0.02, cacheWrite: 0.03, output: 0.1 },
              cacheSavingsUsd: 0.04,
              records: 2,
              unpricedRecords: 0,
              pricedCachedInputTokens: 30,
              fastCostUsd: 0.05,
              speedPremiumUsd: 0.02,
            },
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              model: "claude-opus-4-6",
              project: cleanKey,
              agent: "agt-1",
              totals: {
                uncachedInputTokens: 200,
                cachedInputTokens: 60,
                cacheCreationTokens: 20,
                outputTokens: 70,
                reasoningTokens: 15,
              },
              costUsd: 0.5,
              categoryCostUsd: { input: 0.2, cacheRead: 0.04, cacheWrite: 0.06, output: 0.2 },
              cacheSavingsUsd: 0.08,
              records: 3,
              unpricedRecords: 1,
              unpricedTokens: 12,
              pricedCachedInputTokens: 50,
              ultrafastCostUsd: 0.07,
              speedPremiumUsd: -0.01,
            },
          ],
          activityBuckets: [
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              kind: "tool",
              name: "read_file",
              project: dirtyKey,
              agent: "agt-1",
              calls: 2,
              errors: 1,
              durationMs: 300,
              durationCount: 2,
              estInputTokens: 100,
              estOutputTokens: 200,
            },
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              kind: "tool",
              name: "read_file",
              project: cleanKey,
              agent: "agt-1",
              calls: 4,
              errors: 0,
              durationMs: 500,
              durationCount: 3,
              estInputTokens: 250,
              estOutputTokens: 400,
            },
          ],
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
        }),
        nowMs,
      );
      const usage = store.queryMachineUsage(
        {
          machineId: "pc-1",
          since: "2026-12-19T00:00:00.000Z",
          until: "2026-12-21T00:00:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
        },
        nowMs,
      );
      expect(usage?.buckets).toHaveLength(1);
      expect(usage?.buckets[0]?.project).toBe(cleanKey);
      expect(usage?.buckets[0]?.totals).toEqual({
        uncachedInputTokens: 300,
        cachedInputTokens: 100,
        cacheCreationTokens: 30,
        outputTokens: 120,
        reasoningTokens: 20,
      });
      expect(usage?.buckets[0]?.costUsd).toBeCloseTo(0.75, 6);
      expect(usage?.buckets[0]?.records).toBe(5);
      expect(usage?.buckets[0]?.unpricedRecords).toBe(1);
      expect(usage?.buckets[0]?.unpricedTokens).toBe(12);
      expect(usage?.buckets[0]?.pricedCachedInputTokens).toBe(80);
      expect(usage?.buckets[0]?.fastCostUsd).toBeCloseTo(0.05, 6);
      expect(usage?.buckets[0]?.ultrafastCostUsd).toBeCloseTo(0.07, 6);
      expect(usage?.buckets[0]?.speedPremiumUsd).toBeCloseTo(0.01, 6);

      expect(usage?.activityBuckets).toHaveLength(1);
      expect(usage?.activityBuckets?.[0]?.project).toBe(cleanKey);
      expect(usage?.activityBuckets?.[0]?.calls).toBe(6);
      expect(usage?.activityBuckets?.[0]?.errors).toBe(1);
      expect(usage?.activityBuckets?.[0]?.durationMs).toBe(800);
      expect(usage?.activityBuckets?.[0]?.durationCount).toBe(5);
      expect(usage?.activityBuckets?.[0]?.estInputTokens).toBe(350);
      expect(usage?.activityBuckets?.[0]?.estOutputTokens).toBe(600);

      expect(usage?.projects?.[dirtyKey]).toBeUndefined();
      expect(usage?.projects?.[cleanKey]).toEqual({
        name: "demo",
        root: "/repo/demo",
        remote: "https://github.com/acme/demo.git",
        sessions: 5,
      });

      // Coalescing two legacy activity rows (4 timed + 5 untimed, both missing durationCount)
      // must persist explicit durationCount=4 instead of null (which would count all 9 as timed).
      store.ingest(
        makeIngest({
          seq: 2,
          usageBuckets: [],
          activityBuckets: [
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              kind: "tool",
              name: "bash",
              project: dirtyKey,
              agent: "agt-1",
              calls: 4,
              errors: 0,
              durationMs: 400,
            },
            {
              bucket: "2026-12-19T17",
              provider: "claude",
              kind: "tool",
              name: "bash",
              project: cleanKey,
              agent: "agt-1",
              calls: 5,
              errors: 1,
            },
          ],
        }),
        nowMs + 1000,
      );
      const legacyMerged = store.queryMachineUsage(
        {
          machineId: "pc-1",
          since: "2026-12-19T00:00:00.000Z",
          until: "2026-12-21T00:00:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
        },
        nowMs + 1000,
      );
      expect(legacyMerged?.activityBuckets).toHaveLength(1);
      expect(legacyMerged?.activityBuckets?.[0]).toMatchObject({
        project: cleanKey,
        calls: 9,
        errors: 1,
        durationMs: 400,
        durationCount: 4,
      });
    } finally {
      store.close();
    }
  });

  it("suppresses stale generic quotaSeries in queryWidget once named accounts exist for that provider", () => {
    const store = new HubStore({ dbPath: ":memory:", retentionDays: 180 });
    try {
      const nowMs = Date.parse("2026-12-23T21:00:00.000Z");
      store.ingest(
        makeIngest({
          seq: 1,
          quotaSnapshots: [
            {
              provider: "antigravity",
              accountKey: "antigravity",
              accountLabel: "Antigravity",
              planLabel: null,
              windowId: "gemini-weekly",
              windowLabel: "Gemini · Weekly",
              remainingPct: 43,
              resetsAtMs: null,
              durationSeconds: 604800,
              capturedAtMs: Date.parse("2026-12-23T01:33:11.000Z"),
              source: "usage_report",
            },
            {
              provider: "antigravity",
              accountKey: "alice@example.com",
              accountLabel: "alice@example.com",
              planLabel: null,
              windowId: "gemini-weekly",
              windowLabel: "Gemini · Weekly",
              remainingPct: 42,
              resetsAtMs: null,
              durationSeconds: 604800,
              capturedAtMs: Date.parse("2026-12-23T18:48:53.000Z"),
              source: "usage_report",
            },
            {
              provider: "codex",
              accountKey: "codex-passive",
              accountLabel: "Codex",
              planLabel: null,
              windowId: "5h",
              windowLabel: "5h",
              remainingPct: 80,
              resetsAtMs: null,
              durationSeconds: 18000,
              capturedAtMs: Date.parse("2026-12-23T18:48:53.000Z"),
              source: "codex_passive",
            },
          ],
        }),
        nowMs,
      );

      const widget = store.queryWidget({ tz: "UTC", quotaDays: 7 }, nowMs);
      expect(widget.quotaSeries.map((s) => [s.provider, s.accountKey])).toEqual([
        ["antigravity", "alice@example.com"],
        ["codex", "codex-passive"],
      ]);
    } finally {
      store.close();
    }
  });
});
