import { isSourceAgent } from "@token-tally/protocol";

/** One bucket row of a (provider, hour), with the amounts a replacement must not lower. */
export interface HourPart {
  readonly hour: string;
  /** What the amounts belong to, apart from the agent: a model and project, say. */
  readonly of: string;
  readonly agent: string;
  readonly amounts: readonly number[];
}

function sums(parts: Iterable<HourPart>): Map<string, { readonly hour: string; readonly amounts: number[] }> {
  const out = new Map<string, { readonly hour: string; readonly amounts: number[] }>();
  for (const part of parts) {
    const of = `${part.hour}\0${part.of}`;
    const keys = [of];
    if (part.agent) keys.push(`${of}\0any label`);
    if (part.agent && !isSourceAgent(part.agent)) keys.push(`${of}\0agent\0${part.agent}`);
    for (const key of keys) {
      const held = out.get(key);
      if (held) part.amounts.forEach((amount, i) => (held.amounts[i]! += amount));
      else out.set(key, { hour: part.hour, amounts: [...part.amounts] });
    }
  }
  return out;
}

/**
 * The stored hours an upload may replace: it brings at least as much of everything they hold, so only
 * labels change. Transcripts deleted since, a lost project, agent or label keep the hour as it is.
 */
export function splitStoredHours(
  stored: readonly HourPart[],
  uploaded: readonly HourPart[],
): { readonly replaceable: ReadonlySet<string>; readonly kept: ReadonlySet<string> } {
  const incoming = sums(uploaded);
  const kept = new Set<string>();
  for (const [key, { hour, amounts }] of sums(stored)) {
    const found = incoming.get(key)?.amounts;
    if (!found || amounts.some((amount, i) => found[i]! < amount)) kept.add(hour);
  }
  return { kept, replaceable: new Set(stored.map((part) => part.hour).filter((hour) => !kept.has(hour))) };
}
