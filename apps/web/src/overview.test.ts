import { describe, expect, it } from "bun:test";
import type { UsageOverviewBucket } from "@token-tally/protocol";
import { axisTicks, shapeOverview } from "./overview.js";

const PERIODS = ["2026-12-21", "2026-12-22", "2026-12-23"];
const BUCKETS: UsageOverviewBucket[] = [
  { bucket: "2026-12-21", provider: "codex", source: "cli", costUsd: 1, tokens: 900 },
  { bucket: "2026-12-21", provider: "claude", source: "paseo", costUsd: 6, tokens: 100 },
  { bucket: "2026-12-23", provider: "claude", source: "paseo", costUsd: 2, tokens: 50 },
  { bucket: "2026-12-23", provider: "claude", source: "unidentified", costUsd: 4, tokens: 40 },
  { bucket: "2026-12-23", provider: "codex", source: "paseo", costUsd: 3, tokens: 700 },
];

describe("shapeOverview", () => {
  it("splits each period by source, in the fixed source order, with days without usage at zero", () => {
    const view = shapeOverview(BUCKETS, PERIODS, "cost", "source");
    expect(view.series).toEqual([
      { key: "paseo", values: [6, 0, 5], total: 11 },
      { key: "cli", values: [1, 0, 0], total: 1 },
      { key: "unidentified", values: [0, 0, 4], total: 4 },
    ]);
    expect(view.total).toBe(16);
  });

  it("splits by harness and keeps the row order when the metric changes", () => {
    const cost = shapeOverview(BUCKETS, PERIODS, "cost", "harness");
    const tokens = shapeOverview(BUCKETS, PERIODS, "tokens", "harness");
    expect(cost.series).toEqual([
      { key: "claude", values: [6, 0, 6], total: 12 },
      { key: "codex", values: [1, 0, 3], total: 4 },
    ]);
    expect(tokens.series).toEqual([
      { key: "claude", values: [100, 0, 90], total: 190 },
      { key: "codex", values: [900, 0, 700], total: 1600 },
    ]);
  });

  it("ranks harnesses by cost, not by name", () => {
    const buckets: UsageOverviewBucket[] = [
      { bucket: "2026-12-21", provider: "claude", source: "cli", costUsd: 1, tokens: 1 },
      { bucket: "2026-12-21", provider: "pi", source: "cli", costUsd: 9, tokens: 1 },
    ];
    const view = shapeOverview(buckets, PERIODS, "cost", "harness");
    expect(view.table.rows.map((row) => row.harness)).toEqual(["pi", "claude"]);
  });

  it("crosses harness with source, whichever one the chart shows", () => {
    for (const dimension of ["harness", "source"] as const) {
      const { table } = shapeOverview(BUCKETS, PERIODS, "cost", dimension);
      expect(table.sources).toEqual(["paseo", "cli", "unidentified"]);
      expect(table.rows).toEqual([
        { harness: "claude", values: [8, 0, 4], total: 12 },
        { harness: "codex", values: [3, 1, 0], total: 4 },
      ]);
    }
  });

  it("is empty without usage", () => {
    const view = shapeOverview([], PERIODS, "tokens", "source");
    expect(view).toEqual({ series: [], total: 0, table: { sources: [], rows: [] } });
  });
});

describe("axisTicks", () => {
  it("covers the largest value in at most five round steps", () => {
    expect(axisTicks(4)).toEqual([0, 1, 2, 3, 4]);
    expect(axisTicks(16)).toEqual([0, 5, 10, 15, 20]);
    expect(axisTicks(1000)).toEqual([0, 250, 500, 750, 1000]);
    expect(axisTicks(0.3)).toEqual([0, 0.1, 0.2, 0.3]);
  });

  it("still draws an axis when every value is zero", () => {
    expect(axisTicks(0)).toEqual([0, 1]);
  });
});
