import type { UsageOverviewBucket, UsageSource } from "@token-tally/protocol";

export type OverviewMetric = "cost" | "tokens";
export type OverviewDimension = "harness" | "source";
export type Harness = UsageOverviewBucket["provider"];

export interface OverviewSeries {
  readonly key: Harness | UsageSource;
  /** One value per period of the window. */
  readonly values: readonly number[];
  readonly total: number;
}

export interface OverviewTable {
  readonly sources: readonly UsageSource[];
  readonly rows: readonly {
    readonly harness: Harness;
    /** One value per entry of `sources`. */
    readonly values: readonly number[];
    readonly total: number;
  }[];
}

export interface OverviewShape {
  readonly series: readonly OverviewSeries[];
  readonly total: number;
  readonly table: OverviewTable;
}

export const SOURCE_ORDER: readonly UsageSource[] = ["paseo", "t3-code", "cli", "desktop", "unidentified"];

export const SOURCE_LABELS: Record<UsageSource, string> = {
  paseo: "Paseo",
  "t3-code": "T3 Code",
  cli: "CLI",
  desktop: "Desktop",
  unidentified: "Unidentified",
};

function sumBy(
  buckets: readonly UsageOverviewBucket[],
  keyOf: (bucket: UsageOverviewBucket) => string,
  amountOf: (bucket: UsageOverviewBucket) => number,
): (key: string) => number {
  const sums = new Map<string, number>();
  for (const bucket of buckets) {
    const key = keyOf(bucket);
    sums.set(key, (sums.get(key) ?? 0) + amountOf(bucket));
  }
  return (key) => sums.get(key) ?? 0;
}

export function shapeOverview(
  buckets: readonly UsageOverviewBucket[],
  periods: readonly string[],
  metric: OverviewMetric,
  dimension: OverviewDimension,
): OverviewShape {
  const amount = (bucket: UsageOverviewBucket) => (metric === "cost" ? bucket.costUsd : bucket.tokens);

  // Harnesses are ranked by cost under both metrics, so switching the metric does not move the rows.
  const costOf = sumBy(buckets, (b) => b.provider, (b) => b.costUsd);
  const harnesses = [...new Set(buckets.map((b) => b.provider))].sort(
    (a, b) => costOf(b) - costOf(a) || a.localeCompare(b),
  );
  const present = new Set(buckets.map((b) => b.source));
  const sources = SOURCE_ORDER.filter((source) => present.has(source));

  const keyOf = (bucket: UsageOverviewBucket) => (dimension === "harness" ? bucket.provider : bucket.source);
  const totalOf = sumBy(buckets, keyOf, amount);
  const valueAt = sumBy(buckets, (b) => `${keyOf(b)}\n${b.bucket}`, amount);
  const harnessTotal = sumBy(buckets, (b) => b.provider, amount);
  const crossed = sumBy(buckets, (b) => `${b.provider}\n${b.source}`, amount);

  return {
    series: (dimension === "harness" ? harnesses : sources).map((key) => ({
      key,
      values: periods.map((period) => valueAt(`${key}\n${period}`)),
      total: totalOf(key),
    })),
    total: buckets.reduce((sum, bucket) => sum + amount(bucket), 0),
    table: {
      sources,
      rows: harnesses.map((harness) => ({
        harness,
        values: sources.map((source) => crossed(`${harness}\n${source}`)),
        total: harnessTotal(harness),
      })),
    },
  };
}

/** Round axis values from zero up to at least `max`. */
export function axisTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const magnitude = 10 ** Math.floor(Math.log10(max / 4));
  const step = [1, 2.5, 5, 10].map((factor) => factor * magnitude).find((size) => max / size <= 4) ?? max;
  const count = Math.ceil(Number((max / step).toFixed(6)));
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
}
