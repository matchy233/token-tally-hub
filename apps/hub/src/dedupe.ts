import { sanitizeProjectKey, type UsageProvider } from "@token-tally/protocol";
import type { RawActivityRow, RawSourceRow, RawUsageRow } from "./store.js";

const HOUR_MS = 60 * 60 * 1000;

export interface SessionHourRow {
  readonly machine_id: string;
  readonly provider: UsageProvider;
  readonly bucket_ms: number;
  readonly session: string;
  readonly project: string | null;
  readonly agent: string | null;
}

type UnitRow = Pick<RawUsageRow, "machine_id" | "provider" | "bucket_ms"> & {
  readonly project: string | null;
  readonly agent: string | null;
};

/** One machine's rows for one provider, hour, project and agent: the finest grain sessions can be matched at. */
interface Unit {
  readonly key: string;
  readonly machineId: string;
  readonly provider: UsageProvider;
  readonly project: string;
  readonly agent: string;
  readonly hourMs: number;
  readonly content: string[];
  hasUsage: boolean;
  tokens: number;
  costUsd: number;
  calls: number;
}

interface KnownUnit {
  readonly unit: Unit;
  readonly sessions: ReadonlySet<string>;
}

export interface Duplicates {
  readonly isDuplicate: (row: UnitRow) => boolean;
  readonly notes: string[];
}

function unitKey(row: UnitRow, hourMs = Number(row.bucket_ms)): string {
  const project = row.project ? sanitizeProjectKey(row.project) : "";
  return [row.machine_id, row.provider, hourMs, project, row.agent ?? ""].join("\0");
}

function addTo<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const held = groups.get(key);
  if (held) held.push(value);
  else groups.set(key, [value]);
}

function buildUnits(usage: readonly RawUsageRow[], activity: readonly RawActivityRow[]): Unit[] {
  const units = new Map<string, Unit>();
  const unitOf = (row: UnitRow): Unit => {
    const key = unitKey(row);
    let unit = units.get(key);
    if (!unit) {
      unit = {
        key,
        machineId: row.machine_id,
        provider: row.provider,
        project: row.project ? sanitizeProjectKey(row.project) : "",
        agent: row.agent ?? "",
        hourMs: Number(row.bucket_ms),
        content: [],
        hasUsage: false,
        tokens: 0,
        costUsd: 0,
        calls: 0,
      };
      units.set(key, unit);
    }
    return unit;
  };
  for (const row of usage) {
    const unit = unitOf(row);
    const tokens = [
      row.uncached_input_tokens,
      row.cached_input_tokens,
      row.cache_creation_tokens,
      row.output_tokens,
    ].map(Number);
    unit.hasUsage = true;
    unit.tokens += tokens.reduce((sum, n) => sum + n, 0);
    unit.costUsd += Number(row.cost_usd);
    unit.content.push(JSON.stringify([row.model, ...tokens, Number(row.records)]));
  }
  for (const row of activity) {
    const unit = unitOf(row);
    unit.calls += Number(row.calls);
    unit.content.push(
      JSON.stringify([row.kind, row.namespace, row.name, Number(row.calls), Number(row.errors)]),
    );
  }
  return [...units.values()];
}

/** Most usage first. Never by upload time: uploading the same data again must not change a total. */
function compareUnits(a: Unit, b: Unit): number {
  return (
    b.tokens - a.tokens ||
    b.costUsd - a.costUsd ||
    b.calls - a.calls ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

function sessionLookup(sessionHours: readonly SessionHourRow[]): (unit: Unit) => ReadonlySet<string> {
  const byUnit = new Map<string, Set<string>>();
  for (const row of sessionHours) {
    const key = unitKey(row);
    const held = byUnit.get(key);
    if (held) held.add(row.session);
    else byUnit.set(key, new Set([row.session]));
  }
  const none: ReadonlySet<string> = new Set();
  return (unit) => {
    const at = (hourMs: number) =>
      byUnit.get([unit.machineId, unit.provider, hourMs, unit.project, unit.agent].join("\0"));
    const inHour = at(unit.hourMs);
    if (inHour || unit.hasUsage) return inHour ?? none;
    // Agents record sessions only for hours with usage; a tool call just past the hour has none.
    return at(unit.hourMs - HOUR_MS) ?? at(unit.hourMs + HOUR_MS) ?? none;
  };
}

/** Machines signed in to one cloud account read the same usage, so one of them counts per hour. */
function accountDuplicates(units: readonly Unit[], accountsOf: (unit: Unit) => readonly string[]): Set<Unit> {
  const byAccount = new Map<string, Unit[]>();
  for (const unit of units) for (const account of accountsOf(unit)) addTo(byAccount, account, unit);
  const duplicates = new Set<Unit>();
  for (const shared of byAccount.values()) {
    const machines = new Map<string, Unit>();
    for (const unit of shared) {
      const held = machines.get(unit.machineId);
      if (!held) machines.set(unit.machineId, { ...unit, key: unit.machineId });
      else {
        held.tokens += unit.tokens;
        held.costUsd += unit.costUsd;
        held.calls += unit.calls;
      }
    }
    const kept = [...machines.values()].sort(compareUnits)[0];
    for (const unit of shared) if (unit.machineId !== kept?.machineId) duplicates.add(unit);
  }
  return duplicates;
}

/** A unit repeats others when every session in it is already counted from a unit with more usage. */
function sessionDuplicates(known: readonly KnownUnit[]): Set<Unit> {
  const counted = new Set<string>();
  const duplicates = new Set<Unit>();
  const ranked = [...known].sort(
    (a, b) =>
      b.unit.tokens - a.unit.tokens || b.sessions.size - a.sessions.size || compareUnits(a.unit, b.unit),
  );
  for (const { unit, sessions } of ranked) {
    if ([...sessions].every((session) => counted.has(session))) duplicates.add(unit);
    else for (const session of sessions) counted.add(session);
  }
  return duplicates;
}

/** Without session IDs, only identical rows from machines reporting the same store are taken as copies. */
function contentDuplicates(
  known: readonly Unit[],
  anonymous: readonly Unit[],
  storesOf: (unit: Unit) => readonly string[],
): Set<Unit> {
  const signatures = (unit: Unit) =>
    storesOf(unit).map((store) =>
      JSON.stringify([store, unit.project, unit.agent, [...unit.content].sort()]),
    );
  const seen = new Set(known.flatMap(signatures));
  const duplicates = new Set<Unit>();
  for (const unit of [...anonymous].sort(compareUnits)) {
    const own = signatures(unit);
    if (own.some((signature) => seen.has(signature))) duplicates.add(unit);
    for (const signature of own) seen.add(signature);
  }
  return duplicates;
}

function identityLookup(
  sources: readonly RawSourceRow[],
  field: "store_id" | "account_id",
): (unit: Unit) => readonly string[] {
  const ids = new Map<string, string[]>();
  for (const source of sources) {
    const id = source[field];
    if (source.status === "ok" && id) addTo(ids, `${source.machine_id}\0${source.provider}`, id);
  }
  return (unit) => ids.get(`${unit.machineId}\0${unit.provider}`) ?? [];
}

/**
 * Finds usage that several machines report for the same sessions: a folder two machines read, or
 * history copied between them. Each hour is judged on its own sessions, so shared history never
 * hides other usage. `sessionHours` must reach one hour past the rows on both sides.
 */
export function findDuplicates(input: {
  readonly usage: readonly RawUsageRow[];
  readonly activity: readonly RawActivityRow[];
  readonly sessionHours: readonly SessionHourRow[];
  readonly sources: readonly RawSourceRow[];
}): Duplicates {
  const accountsOf = identityLookup(input.sources, "account_id");
  const storesOf = identityLookup(input.sources, "store_id");
  const sessionsOf = sessionLookup(input.sessionHours);
  const byHour = new Map<string, Unit[]>();
  for (const unit of buildUnits(input.usage, input.activity)) {
    addTo(byHour, `${unit.provider}\0${unit.hourMs}`, unit);
  }

  const duplicateKeys = new Set<string>();
  const hoursByMachine = new Map<string, Set<number>>();
  for (const units of byHour.values()) {
    if (new Set(units.map((unit) => unit.machineId)).size < 2) continue;
    const accountCopies = accountDuplicates(units, accountsOf);
    const rest = units
      .filter((unit) => !accountCopies.has(unit))
      .map((unit) => ({ unit, sessions: sessionsOf(unit) }));
    const known = rest.filter(({ sessions }) => sessions.size > 0);
    const anonymous = rest.filter(({ sessions }) => sessions.size === 0).map(({ unit }) => unit);
    const duplicates = [
      ...accountCopies,
      ...sessionDuplicates(known),
      ...contentDuplicates(known.map(({ unit }) => unit), anonymous, storesOf),
    ];
    for (const unit of duplicates) {
      duplicateKeys.add(unit.key);
      const machine = `${unit.provider}\0${unit.machineId}`;
      hoursByMachine.set(machine, (hoursByMachine.get(machine) ?? new Set()).add(unit.hourMs));
    }
  }

  return {
    isDuplicate: (row) => duplicateKeys.has(unitKey(row)),
    notes: [...hoursByMachine].sort().map(([machine, hours]) => {
      const [provider, machineId] = machine.split("\0");
      return `Deduplicated ${provider}: ${hours.size} hour(s) from ${machineId} are already counted from other machines.`;
    }),
  };
}
