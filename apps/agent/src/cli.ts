#!/usr/bin/env node
import * as NodeOS from "node:os";
import { createHubClient } from "@token-tally/hub-client";
import { AgentCollector, rejectedUploadsMessage, startAgentLoop } from "./collector.js";
import { AgentStateStore, defaultAgentDataDir } from "./state.js";

function parseArgs(argv: readonly string[]) {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags.set(arg.slice(2), next);
        i += 1;
      } else {
        flags.set(arg.slice(2), true);
      }
    }
  }
  return flags;
}

function flagString(flags: Map<string, string | true>, key: string, envVal?: string): string | undefined {
  const v = flags.get(key);
  if (typeof v === "string") return v;
  return envVal?.trim() || undefined;
}

function flagBool(flags: Map<string, string | true>, key: string, envVal?: string): boolean {
  const v = flags.get(key);
  if (v === true) return true;
  if (typeof v === "string") return v === "1" || v.toLowerCase() === "true";
  return envVal === "1" || envVal?.toLowerCase() === "true";
}

function flagInt(
  flags: Map<string, string | true>,
  key: string,
  envVal: string | undefined,
  fallback: number,
): number {
  const raw = flagString(flags, key, envVal);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.has("help") || flags.has("h")) {
    console.log(`token-tally-agent — Self-hosted Token Tally collector daemon

Options:
  --hub-url <url>             Hub base URL (env: AGENT_HUB_URL, default: http://127.0.0.1:8787)
  --token <token>             Hub ingest Bearer token (env: AGENT_INGEST_TOKEN)
  --machine-id <id>           Override persisted machine ID (env: AGENT_MACHINE_ID)
  --machine-name <name>       Display name for this machine (env: AGENT_MACHINE_NAME)
  --data-dir <path>           State and scan cache directory (env: AGENT_DATA_DIR)
  --interval <seconds>        Sync interval in seconds (env: AGENT_INTERVAL_SEC, default: 120)
  --lookback-hours <hours>    Trailing UTC hours per sync (env: AGENT_LOOKBACK_HOURS, default: 48)
  --backfill-days <days>      Initial backfill window in days (env: AGENT_BACKFILL_DAYS, default: 30)
  --timeout-ms <ms>           HTTP timeout in ms (env: AGENT_HTTP_TIMEOUT_MS, default: 15000)
  --enable-cursor-remote      Opt-in to Cursor remote usage fetch (default: off)
  --poll-claude-quota         Opt-in to lease-coordinated Claude quota polling (default: off)
  --poll-codex-quota          Opt-in to lease-coordinated Codex CLI quota polling (default: off)
  --once                      Run a single collection cycle and exit
  --relabel-days <days>       With --once: also label stored usage of this many days with its source.
                              Hours where local transcripts hold less than the Hub stay unchanged
`);
    return;
  }

  const hubUrl = flagString(flags, "hub-url", process.env["AGENT_HUB_URL"]) ?? "http://127.0.0.1:8787";
  const token = flagString(flags, "token", process.env["AGENT_INGEST_TOKEN"]);
  const machineId = flagString(flags, "machine-id", process.env["AGENT_MACHINE_ID"]);
  const machineName =
    flagString(flags, "machine-name", process.env["AGENT_MACHINE_NAME"]) ?? NodeOS.hostname();
  const dataDir = flagString(flags, "data-dir", process.env["AGENT_DATA_DIR"]) ?? defaultAgentDataDir();
  const intervalSec = flagInt(flags, "interval", process.env["AGENT_INTERVAL_SEC"], 120);
  const lookbackHours = flagInt(flags, "lookback-hours", process.env["AGENT_LOOKBACK_HOURS"], 48);
  const backfillDays = flagInt(flags, "backfill-days", process.env["AGENT_BACKFILL_DAYS"], 30);
  const timeoutMs = flagInt(flags, "timeout-ms", process.env["AGENT_HTTP_TIMEOUT_MS"], 15_000);
  const enableCursorRemote = flagBool(
    flags,
    "enable-cursor-remote",
    process.env["AGENT_ENABLE_CURSOR_REMOTE"],
  );
  const pollClaudeQuota = flagBool(flags, "poll-claude-quota", process.env["AGENT_POLL_CLAUDE_QUOTA"]);
  const pollCodexQuota = flagBool(flags, "poll-codex-quota", process.env["AGENT_POLL_CODEX_QUOTA"]);
  const runOnce = flagBool(flags, "once");
  const relabelDays = flags.has("relabel-days") ? flagInt(flags, "relabel-days", undefined, 0) : undefined;
  if (relabelDays !== undefined && (relabelDays === 0 || !runOnce || flags.has("backfill-days"))) {
    throw new Error("--relabel-days needs a number of days and --once, and cannot be combined with --backfill-days.");
  }

  const stateStore = new AgentStateStore(dataDir, machineId);
  const hubClient = createHubClient({ baseUrl: hubUrl, token, timeoutMs });
  const collector = new AgentCollector({
    hubClient,
    stateStore,
    dataDir,
    machineName,
    lookbackHours,
    backfillDays,
    enableCursorRemote,
    pollClaudeQuota,
    pollCodexQuota,
  });

  console.log(
    `[agent] Starting (machineId=${stateStore.get().machineId}, hub=${hubUrl}, interval=${intervalSec}s, cursorRemote=${enableCursorRemote}, pollClaude=${pollClaudeQuota}, pollCodex=${pollCodexQuota})`,
  );

  if (runOnce) {
    const res = await collector.collectOnce({
      forceBackfillDays: flags.has("backfill-days") ? backfillDays : undefined,
      relabelDays,
    });
    await collector.flush();
    if (res.rejectedUploads > 0) throw new Error(rejectedUploadsMessage(res.rejectedUploads));
    console.log(
      `[agent] One-shot sync complete: seq=${res.ingestResponse?.seq ?? "?"}, usageBuckets=${res.usageBucketCount}, activityBuckets=${res.activityBucketCount}, quotaSnapshots=${res.quotaSnapshotCount}`,
    );
    if (res.relabelHoursKept !== undefined) {
      console.log(`[agent] Stored usage labelled; ${res.relabelHoursKept} hours kept because local transcripts hold less.`);
    }
    return;
  }

  const loop = startAgentLoop(collector, intervalSec * 1000);
  const shutdown = async (signal: string) => {
    console.log(`[agent] Received ${signal}, finishing in-flight sync…`);
    await loop.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("[agent] Fatal error:", error instanceof Error ? error.message : error);
  process.exit(1);
});
