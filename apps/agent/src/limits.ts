import { execFile } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { promisify } from "node:util";
import { LimitsReadingSchema, type LimitsReading } from "@token-tally/protocol";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 30_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const UNSAFE_SHELL_CHARS = /["%\r\n]/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

// Sync: paseo-token-tally/server/resetCredits/antigravityLimits.ts parseAntigravityTokenEmail.
export function readDefaultAntigravityEmail(home: string): string | null {
  try {
    const raw = NodeFS.readFileSync(
      NodePath.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "utf-8",
    );
    const parsed = asRecord(JSON.parse(raw));
    if (parsed?.["auth_method"] !== "consumer") return null;
    const email = text(parsed["id_token_email"])?.trim().toLowerCase() ?? "";
    return EMAIL_PATTERN.test(email) ? email : null;
  } catch {
    return null;
  }
}

export function enrichAntigravityUsageReports(
  reports: readonly unknown[],
  defaultEmail: string | null,
): unknown[] {
  if (!defaultEmail) return [...reports];
  return reports.map((entry) => {
    const raw = asRecord(entry);
    if (!raw || raw["sourceId"] !== "antigravity") return entry;
    const account = asRecord(raw["account"]);
    if (text(account?.["label"])) return entry;
    return { ...raw, account: { ...(account ?? {}), label: defaultEmail } };
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.flatMap((item) => (asRecord(item) ? [asRecord(item)!] : [])) : [];
}

function reportError(report: Record<string, unknown>, status: string): string | null {
  if (status === "error") return text(report["error"]) ?? text(asRecord(report["error"])?.["message"]) ?? "Error";
  if (status === "unavailable") return text(asRecord(report["problem"])?.["message"]) ?? "Unavailable";
  return null;
}

// Sync: Paseo's listLegacyUsage() in packages/server/src/server/plugins/usage-sources/index.ts
// builds the plugin's `providers.listUsage()` readings from these reports the same way.
function readingOf(entry: unknown): LimitsReading | null {
  const raw = asRecord(entry);
  const report = asRecord(raw?.["report"]);
  const status = text(report?.["status"]);
  if (raw === null || report === null || status === null || status === "not_fetched") return null;
  const sourceLabel = text(raw["sourceLabel"]);
  const accountLabel = text(asRecord(raw["account"])?.["label"]);
  const available = status === "available";
  const parsed = LimitsReadingSchema.safeParse({
    id: raw["id"],
    providerId: raw["sourceId"],
    displayName: accountLabel ? `${sourceLabel} (${accountLabel})` : (sourceLabel ?? text(raw["sourceId"])),
    status,
    planLabel: available ? text(report["planLabel"]) : null,
    sourceLabel,
    fetchedAt: text(raw["fetchedAt"]),
    windows: available ? records(report["windows"]) : [],
    balances: available ? records(report["balances"]) : [],
    details: available ? records(report["details"]) : [],
    error: reportError(report, status),
  });
  return parsed.success ? parsed.data : null;
}

export function limitsFromUsageReports(reports: readonly unknown[]): LimitsReading[] {
  return reports.flatMap((entry) => {
    const reading = readingOf(entry);
    return reading === null ? [] : [reading];
  });
}

// `paseo` on Windows is a `.cmd` shim, which execFile cannot start without cmd.exe.
function invocation(command: string, args: string[]): { file: string; args: string[]; verbatim: boolean } {
  const shim = process.platform === "win32" && (!/\.[^\\/.]+$/.test(command) || /\.(?:cmd|bat)$/i.test(command));
  if (!shim) return { file: command, args, verbatim: false };
  if ([command, ...args].some((arg) => UNSAFE_SHELL_CHARS.test(arg))) {
    throw new Error("Unsafe character in the Paseo CLI command");
  }
  return {
    file: process.env["ComSpec"] || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${[command, ...args].map((arg) => `"${arg}"`).join(" ")}"`],
    verbatim: true,
  };
}

/** This machine's account usage reports from its Paseo daemon; null when Paseo is missing or not running. */
export async function readUsageReportsViaPaseoCli(environment: NodeJS.ProcessEnv): Promise<unknown[] | null> {
  const args = ["usage", "--json"];
  if (environment["PASEO_HOME"]) args.push("--home", environment["PASEO_HOME"]);
  try {
    const run = invocation(environment["PASEO_CLI"] || "paseo", args);
    const { stdout } = await execFileAsync(run.file, run.args, {
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      windowsVerbatimArguments: run.verbatim,
    });
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
