import type { HubClient } from "@token-tally/hub-client";
import type {
  LimitsReading as HubLimitsReading,
  MachinesPayload,
  QuotaWindowSeries,
  UsageProvider,
} from "@token-tally/protocol";
import { knownProvider } from "paseo-token-tally/contracts";
import type {
  LimitsReading,
  SettingsTransport,
  UsageBackend,
} from "paseo-token-tally/ui";

const READ_ONLY =
  "The Hub shows what each machine's agent reports; change this in Paseo on that machine.";

const readOnly = (): Promise<never> => Promise.reject(new Error(READ_ONLY));

const READ_ONLY_SETTINGS: SettingsTransport = { read: readOnly, write: readOnly, reset: readOnly };

// Sync: paseo-token-tally/client/{claudeLogins,antigravityLogins}.ts use "Claude" / "Antigravity".
const PROVIDER_LABELS: Record<UsageProvider, string> = {
  codex: "Codex",
  claude: "Claude",
  grok: "Grok Build",
  cursor: "Cursor",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  muse: "Muse Code",
  copilot: "GitHub Copilot",
  omp: "OMP",
  kilo: "Kilo Code",
};

function retentionSettings(retentionDays: number): SettingsTransport {
  return {
    read: async () => ({ status: "ready", revision: "hub", values: { retentionDays } }),
    write: readOnly,
    reset: readOnly,
  };
}

/** Paseo's "Source (account)" name, so the screen finds the account's email the way it does in Paseo. */
function accountName(series: QuotaWindowSeries): string {
  if (!series.accountLabel.includes("@")) return series.accountLabel;
  return `${PROVIDER_LABELS[series.provider]} (${series.accountLabel})`;
}

/** Each account's latest reading, rebuilt from the quota history the agents report. */
export function limitsFromQuotaHistory(series: readonly QuotaWindowSeries[], nowMs: number): LimitsReading {
  const accounts = new Map<string, QuotaWindowSeries[]>();
  for (const entry of series) {
    if (entry.currentRemainingPct === null) continue;
    const key = `${entry.provider}\0${entry.accountKey}`;
    accounts.set(key, [...(accounts.get(key) ?? []), entry]);
  }
  const providers = [...accounts.values()].map((windows) => {
    const first = windows[0]!;
    const through = Math.max(...windows.map((w) => w.historyThroughMs ?? 0));
    return {
      providerId: first.provider,
      displayName: accountName(first),
      status: "available" as const,
      planLabel: first.planLabel,
      sourceLabel: null,
      fetchedAt: through > 0 ? new Date(through).toISOString() : null,
      windows: windows.map((w) => ({
        id: w.windowId,
        label: w.windowLabel,
        usedPct: 100 - w.currentRemainingPct!,
        remainingPct: w.currentRemainingPct,
        resetsAt: w.nextResetAtMs === null ? null : new Date(w.nextResetAtMs).toISOString(),
        durationSeconds: w.durationSeconds,
      })),
      balances: [],
      details: [],
      error: null,
    };
  });
  return { providers, now: nowMs };
}

type ProviderUsage = LimitsReading["providers"][number];

/** The agent built this reading from Paseo's own report, so its windows have the screen's shape. */
function providerUsageOf(reading: HubLimitsReading): ProviderUsage {
  return {
    providerId: reading.providerId,
    displayName: reading.displayName,
    status: reading.status as ProviderUsage["status"],
    planLabel: reading.planLabel,
    sourceLabel: reading.sourceLabel,
    fetchedAt: reading.fetchedAt,
    windows: reading.windows as unknown as ProviderUsage["windows"],
    balances: reading.balances as unknown as NonNullable<ProviderUsage["balances"]>,
    details: reading.details as unknown as NonNullable<ProviderUsage["details"]>,
    error: reading.error,
  };
}

function liveAccountKeys(readings: readonly HubLimitsReading[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const reading of readings) {
    const provider = knownProvider(reading.providerId);
    if (provider === null) continue;
    const trimmed = reading.displayName.trim().toLowerCase();
    if (trimmed) keys.add(`${provider}\0${trimmed}`);
    const paren = /\(([^()]*)\)\s*$/.exec(reading.displayName)?.[1]?.trim().toLowerCase();
    if (paren) keys.add(`${provider}\0${paren}`);
  }
  return keys;
}

function isGenericFallbackKey(provider: UsageProvider, accountKey: string): boolean {
  const key = accountKey.trim().toLowerCase();
  return (
    key === provider ||
    key === `${provider}-local` ||
    key === `${provider}-passive` ||
    key === "default"
  );
}

/** Merges live account readings with history-only accounts from agents that do not upload live limits. */
export function mergeLimitsReadings(
  live: readonly HubLimitsReading[],
  historySeries: readonly QuotaWindowSeries[],
  nowMs: number,
): LimitsReading {
  const covered = liveAccountKeys(live);
  const liveProviders = new Set<UsageProvider>();
  for (const reading of live) {
    const provider = knownProvider(reading.providerId);
    if (provider !== null) liveProviders.add(provider);
  }
  const uncoveredSeries = historySeries.filter((entry) => {
    const byKey = `${entry.provider}\0${entry.accountKey.trim().toLowerCase()}`;
    const byLabel = `${entry.provider}\0${entry.accountLabel.trim().toLowerCase()}`;
    if (covered.has(byKey) || covered.has(byLabel)) return false;
    // Generic keys (e.g. "claude", "codex-passive") attach to live cards via readQuotaHistory instead of spawning extra cards.
    if (liveProviders.has(entry.provider) && isGenericFallbackKey(entry.provider, entry.accountKey)) {
      return false;
    }
    return true;
  });
  const fallback = limitsFromQuotaHistory(uncoveredSeries, nowMs);
  return {
    providers: [...live.map(providerUsageOf), ...fallback.providers],
    now: nowMs,
  };
}

/** The Usage screen's data, read from the Hub instead of Paseo's plugin RPCs. */
export function hubUsageBackend(client: HubClient, listed: MachinesPayload): UsageBackend {
  return {
    machines: listed.machines.map((machine) => ({
      serverId: machine.machineId,
      label: machine.machineName,
      // The Hub keeps every machine's figures, so a machine whose agent is not running still reads.
      status: "online" as const,
    })),
    summarize: (machineId, input) =>
      client.getUsageSummary({
        machineId,
        since: input.since,
        until: input.until,
        resolution: input.resolution,
        timeZone: input.timeZone,
      }),
    readLimits: async () => {
      const [read, history] = await Promise.all([
        client.getLimits(),
        client.getQuotaHistory({ days: 7 }).catch(() => null),
      ]);
      const nowMs = read.providers.length > 0 ? Date.parse(read.now) : Date.now();
      return mergeLimitsReadings(read.providers, history?.series ?? [], nowMs);
    },
    listResetCredits: async () => ({ accounts: [], errors: [] }),
    redeemResetCredit: readOnly,
    listClaudeLogins: async () => ({ accounts: [] }),
    listAntigravityLogins: async () => ({ accounts: [] }),
    readQuotaHistory: (input) => client.getQuotaHistory(input),
    recordQuotaSnapshots: async () => ({ recorded: 0, resetsDetected: 0 }),
    settings: {
      history: retentionSettings(listed.retentionDays),
      limits: READ_ONLY_SETTINGS,
      prices: READ_ONLY_SETTINGS,
    },
  };
}
