import { describe, expect, it } from "bun:test";
import type { HubClient } from "@token-tally/hub-client";
import type {
  LimitsPayload,
  MachinesPayload,
  QuotaHistoryOutput,
  UsageSummary,
} from "@token-tally/protocol";
import { hubUsageBackend } from "./hubBackend.js";

function makeClient(overrides: {
  limits?: LimitsPayload;
  history?: QuotaHistoryOutput;
  onSummary?: (machineId: string) => UsageSummary;
}): HubClient {
  return {
    health: async () => {
      throw new Error("unused");
    },
    ingest: async () => {
      throw new Error("unused");
    },
    acquireLease: async () => {
      throw new Error("unused");
    },
    getDashboard: async () => {
      throw new Error("unused");
    },
    getMachines: async () => {
      throw new Error("unused");
    },
    getUsageSummary: async (query) => {
      if (overrides.onSummary) return overrides.onSummary(query.machineId);
      return {
        readAt: "2026-12-20T00:00:00.000Z",
        resolution: query.resolution,
        timeZone: query.timeZone,
        buckets: [],
        activityBuckets: [],
        sources: [],
        pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
        scanDurationMs: 0,
      };
    },
    getLimits: async () =>
      overrides.limits ?? { providers: [], now: "2026-12-20T00:00:00.000Z" },
    getQuotaHistory: async () =>
      overrides.history ?? {
        days: 7,
        bucketHours: 2,
        generatedAt: "2026-12-20T00:00:00.000Z",
        series: [],
      },
    getWidget: async () => {
      throw new Error("unused");
    },
  };
}

describe("hubUsageBackend", () => {
  it("merges live limits with history-only accounts from older agents without duplicating accounts", async () => {
    const listed: MachinesPayload = {
      retentionDays: 180,
      machines: [
        {
          machineId: "desk-1",
          machineName: "Desktop",
          platform: "win32",
          agentVersion: "0.4.0",
          reportedTimeZone: "UTC",
          lastSeenAt: "2026-12-20T00:00:00.000Z",
          lastSeq: 5,
          online: true,
          providers: ["claude"],
        },
        {
          machineId: "mini-1",
          machineName: "Mini",
          platform: "darwin",
          agentVersion: "0.3.0",
          reportedTimeZone: "UTC",
          lastSeenAt: "2026-12-20T00:00:00.000Z",
          lastSeq: 3,
          online: true,
          providers: ["codex"],
        },
      ],
    };

    const client = makeClient({
      limits: {
        now: "2026-12-20T00:00:00.000Z",
        providers: [
          {
            id: "claude:alice",
            providerId: "claude",
            displayName: "Claude (alice@example.com)",
            status: "available",
            planLabel: "Max",
            sourceLabel: "Claude",
            fetchedAt: "2026-12-20T00:00:00.000Z",
            windows: [{ id: "five_hour", label: "5h", usedPct: 25, remainingPct: 75, resetsAt: null }],
            balances: [],
            details: [],
            error: null,
          },
          {
            id: "claude:work",
            providerId: "claude",
            displayName: "Claude (Work)",
            status: "available",
            planLabel: "Pro",
            sourceLabel: "Claude",
            fetchedAt: "2026-12-20T00:00:00.000Z",
            windows: [{ id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null }],
            balances: [],
            details: [],
            error: null,
          },
          {
            id: "antigravity:default",
            providerId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            planLabel: null,
            sourceLabel: "Antigravity",
            fetchedAt: "2026-12-20T00:00:00.000Z",
            windows: [{ id: "5h", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: null }],
            balances: [],
            details: [],
            error: null,
          },
        ],
      },
      history: {
        days: 7,
        bucketHours: 2,
        generatedAt: "2026-12-20T00:00:00.000Z",
        series: [
          // Already covered by live reading (email match) -> must NOT duplicate
          {
            provider: "claude",
            accountKey: "alice@example.com",
            accountLabel: "alice@example.com",
            planLabel: "Max",
            windowId: "five_hour",
            windowLabel: "5h",
            durationSeconds: 18000,
            currentRemainingPct: 75,
            nextResetAtMs: null,
            historyThroughMs: Date.parse("2026-12-20T00:00:00.000Z"),
            mostRecentResetAtMs: null,
            mostRecentResetObserved: false,
            mostRecentResetReason: null,
            bars: [],
            resets: [],
          },
          // Already covered by live reading (parenthesized non-email label) -> must NOT duplicate
          {
            provider: "claude",
            accountKey: "work",
            accountLabel: "Work",
            planLabel: "Pro",
            windowId: "five_hour",
            windowLabel: "5h",
            durationSeconds: 18000,
            currentRemainingPct: 90,
            nextResetAtMs: null,
            historyThroughMs: Date.parse("2026-12-20T00:00:00.000Z"),
            mostRecentResetAtMs: null,
            mostRecentResetObserved: false,
            mostRecentResetReason: null,
            bars: [],
            resets: [],
          },
          // Already covered by live reading (bare display name) -> must NOT duplicate
          {
            provider: "antigravity",
            accountKey: "antigravity",
            accountLabel: "Antigravity",
            planLabel: null,
            windowId: "5h",
            windowLabel: "5h",
            durationSeconds: 18000,
            currentRemainingPct: 95,
            nextResetAtMs: null,
            historyThroughMs: Date.parse("2026-12-20T00:00:00.000Z"),
            mostRecentResetAtMs: null,
            mostRecentResetObserved: false,
            mostRecentResetReason: null,
            bars: [],
            resets: [],
          },
          // Generic fallback series when provider already has a live account -> must NOT duplicate
          {
            provider: "claude",
            accountKey: "claude",
            accountLabel: "Claude",
            planLabel: null,
            windowId: "five_hour",
            windowLabel: "5h",
            durationSeconds: 18000,
            currentRemainingPct: 80,
            nextResetAtMs: null,
            historyThroughMs: Date.parse("2026-12-19T22:00:00.000Z"),
            mostRecentResetAtMs: null,
            mostRecentResetObserved: false,
            mostRecentResetReason: null,
            bars: [],
            resets: [],
          },
          // History-only account from older agent -> MUST be included!
          {
            provider: "codex",
            accountKey: "bob@example.com",
            accountLabel: "bob@example.com",
            planLabel: "Plus",
            windowId: "5h",
            windowLabel: "5h",
            durationSeconds: 18000,
            currentRemainingPct: 60,
            nextResetAtMs: null,
            historyThroughMs: Date.parse("2026-12-19T23:00:00.000Z"),
            mostRecentResetAtMs: null,
            mostRecentResetObserved: false,
            mostRecentResetReason: null,
            bars: [],
            resets: [],
          },
        ],
      },
    });

    const backend = hubUsageBackend(client, listed);
    const reading = await backend.readLimits!();
    expect(reading.providers.map((p) => [p.providerId, p.displayName])).toEqual([
      ["claude", "Claude (alice@example.com)"],
      ["claude", "Claude (Work)"],
      ["antigravity", "Antigravity"],
      ["codex", "Codex (bob@example.com)"],
    ]);
    expect(reading.providers[3]?.windows[0]).toMatchObject({ usedPct: 40, remainingPct: 60 });
  });

  it("drops stale generic history series once named accounts exist for that provider even without live readings", async () => {
    const listed: MachinesPayload = { retentionDays: 180, machines: [] };
    const seriesBase = {
      planLabel: null,
      windowId: "gemini-weekly",
      windowLabel: "Gemini · Weekly",
      durationSeconds: 604800,
      nextResetAtMs: null,
      mostRecentResetAtMs: null,
      mostRecentResetObserved: false,
      mostRecentResetReason: null,
      bars: [],
      resets: [],
    };
    const client = makeClient({
      limits: { now: "2026-12-23T21:00:00.000Z", providers: [] },
      history: {
        days: 7,
        bucketHours: 2,
        generatedAt: "2026-12-23T21:00:00.000Z",
        series: [
          {
            ...seriesBase,
            provider: "antigravity",
            accountKey: "antigravity",
            accountLabel: "Antigravity",
            currentRemainingPct: 43,
            historyThroughMs: Date.parse("2026-12-23T01:33:11.000Z"),
          },
          {
            ...seriesBase,
            provider: "antigravity",
            accountKey: "alice@example.com",
            accountLabel: "alice@example.com",
            currentRemainingPct: 42,
            historyThroughMs: Date.parse("2026-12-23T18:48:53.000Z"),
          },
          {
            ...seriesBase,
            provider: "mistral-vibe",
            accountKey: "vibe@example.com",
            accountLabel: "vibe@example.com",
            windowId: "weekly",
            windowLabel: "Weekly",
            currentRemainingPct: 74,
            historyThroughMs: Date.parse("2026-12-23T18:48:53.000Z"),
          },
          {
            ...seriesBase,
            provider: "codex",
            accountKey: "codex-passive",
            accountLabel: "Codex",
            windowId: "5h",
            windowLabel: "5h",
            durationSeconds: 18000,
            currentRemainingPct: 88,
            historyThroughMs: Date.parse("2026-12-23T18:48:53.000Z"),
          },
        ],
      },
    });

    const reading = await hubUsageBackend(client, listed).readLimits!();
    expect(reading.providers.map((p) => [p.providerId, p.displayName])).toEqual([
      ["antigravity", "Antigravity (alice@example.com)"],
      ["mistral-vibe", "Mistral Vibe (vibe@example.com)"],
      ["codex", "Codex"],
    ]);
  });

  it("summarizes selected machines independently even when the first machine is excluded", async () => {
    const requested: string[] = [];
    const listed: MachinesPayload = {
      retentionDays: 180,
      machines: [
        {
          machineId: "first",
          machineName: "First",
          platform: "win32",
          agentVersion: "0.4.0",
          reportedTimeZone: "UTC",
          lastSeenAt: "2026-12-20T00:00:00.000Z",
          lastSeq: 1,
          online: true,
          providers: ["claude"],
        },
        {
          machineId: "second",
          machineName: "Second",
          platform: "darwin",
          agentVersion: "0.4.0",
          reportedTimeZone: "UTC",
          lastSeenAt: "2026-12-20T00:00:00.000Z",
          lastSeq: 1,
          online: true,
          providers: ["codex"],
        },
      ],
    };
    const client = makeClient({
      onSummary: (machineId) => {
        requested.push(machineId);
        return {
          readAt: "2026-12-20T00:00:00.000Z",
          resolution: "hour",
          timeZone: "UTC",
          buckets: [],
          activityBuckets: [],
          sources: [],
          pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
          scanDurationMs: 0,
        };
      },
    });

    const backend = hubUsageBackend(client, listed);
    expect(backend.machines?.map((m) => m.serverId)).toEqual(["first", "second"]);
    await backend.summarize("second", {
      since: "2026-12-19T00:00:00.000Z",
      until: "2026-12-20T00:00:00.000Z",
      resolution: "hour",
      timeZone: "UTC",
    });
    expect(requested).toEqual(["second"]);
    expect(await backend.settings.history.read()).toEqual({
      status: "ready",
      revision: "hub",
      values: { retentionDays: 180 },
    });
  });
});
