import type { HubClient } from "@token-tally/hub-client";
import type { MachinesPayload, QuotaWindowSeries } from "@token-tally/protocol";
import {
  type LimitsReading,
  PROVIDER_LABELS,
  type SettingsTransport,
  type UsageBackend,
} from "paseo-token-tally/ui";

const READ_ONLY =
  "The Hub shows what each machine's agent reports; change this in Paseo on that machine.";

const readOnly = (): Promise<never> => Promise.reject(new Error(READ_ONLY));

const READ_ONLY_SETTINGS: SettingsTransport = { read: readOnly, write: readOnly, reset: readOnly };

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
    readLimits: async () => limitsFromQuotaHistory((await client.getQuotaHistory({ days: 7 })).series, Date.now()),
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
