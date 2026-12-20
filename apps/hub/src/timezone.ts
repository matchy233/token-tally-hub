import type { DashboardRange, UsageResolution } from "@token-tally/protocol";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

export function getZonedParts(epochMs: number, timeZone: string): ZonedParts {
  const parts = getPartsFormatter(timeZone).formatToParts(new Date(epochMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }
  return { year, month, day, hour, minute };
}

export function formatBucketInTimeZone(
  epochMs: number,
  timeZone: string,
  resolution: UsageResolution,
): string {
  const p = getZonedParts(epochMs, timeZone);
  const date = `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  if (resolution === "day") return date;
  return `${date}T${String(p.hour).padStart(2, "0")}`;
}

/**
 * Returns the UTC epoch ms corresponding to 00:00:00 of the local calendar day
 * containing `epochMs` in `timeZone` (handles DST transitions accurately).
 */
export function startOfLocalDayMs(epochMs: number, timeZone: string): number {
  const p = getZonedParts(epochMs, timeZone);
  return localMidnightToUtcMs(p.year, p.month, p.day, timeZone);
}

/**
 * Shifts a local calendar date by `deltaDays` and returns its UTC midnight instant.
 */
export function shiftLocalDayStartMs(epochMs: number, timeZone: string, deltaDays: number): number {
  const p = getZonedParts(epochMs, timeZone);
  const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day + deltaDays, 12, 0, 0));
  return localMidnightToUtcMs(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
    timeZone,
  );
}

function localMidnightToUtcMs(year: number, month: number, day: number, timeZone: string): number {
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  // Two-pass offset refinement handles DST jumps accurately.
  let guess = targetUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = getZonedParts(guess, timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      0,
      0,
    );
    const diff = actualAsUtc - targetUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

export function resolveRangeWindow(
  range: DashboardRange,
  nowMs: number,
  timeZone: string,
): {
  readonly sinceMs: number;
  readonly untilMs: number;
  readonly resolution: UsageResolution;
} {
  const untilMs = Math.ceil(nowMs / HOUR_MS) * HOUR_MS;
  if (range === "24h") {
    return { sinceMs: untilMs - 24 * HOUR_MS, untilMs, resolution: "hour" };
  }
  if (range === "7d") {
    return { sinceMs: shiftLocalDayStartMs(nowMs, timeZone, -6), untilMs, resolution: "day" };
  }
  if (range === "30d") {
    return { sinceMs: shiftLocalDayStartMs(nowMs, timeZone, -29), untilMs, resolution: "day" };
  }
  if (range === "90d") {
    return { sinceMs: shiftLocalDayStartMs(nowMs, timeZone, -89), untilMs, resolution: "day" };
  }
  // "all": go back 365 days max or earliest stored bucket
  return { sinceMs: 0, untilMs, resolution: "day" };
}
