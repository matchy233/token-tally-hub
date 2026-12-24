import type { UsageSource } from "@token-tally/protocol";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  formatMetric,
  formatPercent,
  localTimeZone,
  PAGE_MAX_WIDTH,
  PROVIDER_LABELS,
  providerColors,
  RANGE_OPTIONS,
  Segmented,
  usageWindow,
  type UsageRange,
} from "paseo-token-tally/ui";
import { type CSSProperties, useMemo, useState } from "react";
import { type HubConnection, LoadingScreen } from "./HubShell.js";
import { type ChartKind, OverviewChart } from "./OverviewChart.js";
import {
  type Harness,
  type OverviewDimension,
  type OverviewMetric,
  type OverviewTable,
  shapeOverview,
  SOURCE_LABELS,
} from "./overview.js";
import type { PluginTheme } from "./shims/paseoCore.js";
import { sourceColors } from "./theme.js";

const METRICS = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
] as const;
const DIMENSIONS = [
  { value: "harness", label: "Harness" },
  { value: "source", label: "Source" },
] as const;
const CHARTS = [
  { value: "line", label: "Line" },
  { value: "bar", label: "Bar" },
] as const;

const PAGE_STYLE = { "--tt-page-max": `${PAGE_MAX_WIDTH}px` } as CSSProperties;

/** Usage of every machine, split by harness and by the app each session was started from. */
export function OverviewPage({ theme, client }: HubConnection & { readonly theme: PluginTheme }) {
  const [range, setRange] = useState<UsageRange>("30d");
  const [metric, setMetric] = useState<OverviewMetric>("cost");
  const [dimension, setDimension] = useState<OverviewDimension>("source");
  const [chart, setChart] = useState<ChartKind>("line");

  const usage = useQuery({
    queryKey: ["hub-overview", client, range],
    queryFn: async () => {
      const { input, periods } = usageWindow(range, new Date(), localTimeZone());
      return { periods, overview: await client.getUsageOverview(input) };
    },
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  const shape = useMemo(
    () => (usage.data ? shapeOverview(usage.data.overview.buckets, usage.data.periods, metric, dimension) : null),
    [usage.data, metric, dimension],
  );
  const harnessColors = providerColors(theme);
  const sourceInks = sourceColors(theme);
  const series = (shape?.series ?? []).map((entry) => ({
    ...entry,
    label: entry.key in SOURCE_LABELS ? SOURCE_LABELS[entry.key as UsageSource] : PROVIDER_LABELS[entry.key as Harness],
    color: entry.key in sourceInks ? sourceInks[entry.key as UsageSource] : harnessColors[entry.key as Harness],
  }));
  const metricName = metric === "cost" ? "Cost" : "Tokens";

  return (
    <main className="tt-overview" style={PAGE_STYLE}>
      <div className="tt-overview-body">
        <div className="tt-overview-toolbar">
          <Segmented theme={theme} label="Time range" options={RANGE_OPTIONS} value={range} onChange={setRange} />
          <Segmented theme={theme} label="Metric" options={METRICS} value={metric} onChange={setMetric} />
          <Segmented theme={theme} label="Split by" options={DIMENSIONS} value={dimension} onChange={setDimension} />
          <Segmented theme={theme} label="Chart type" options={CHARTS} value={chart} onChange={setChart} />
        </div>

        {usage.error ? (
          <div role="alert" className="tt-overview-toolbar" style={{ marginTop: 24 }}>
            <span>Usage could not be read: {usage.error.message}</span>
            <button type="button" className="tt-btn" onClick={() => void usage.refetch()}>
              Try again
            </button>
          </div>
        ) : null}

        {!shape || !usage.data ? (
          usage.error ? null : <LoadingScreen theme={theme} />
        ) : series.length === 0 ? (
          <p className="tt-muted" style={{ marginTop: 24 }}>
            No usage in this time range.
          </p>
        ) : (
          <div className={usage.isPlaceholderData ? "tt-stale" : undefined}>
            <div className="tt-overview-grid">
              <section>
                <h2>Usage over time</h2>
                <OverviewChart
                  series={series}
                  periods={usage.data.periods}
                  resolution={usage.data.overview.resolution}
                  metric={metric}
                  kind={chart}
                  total={shape.total}
                  label={`${metricName} per ${usage.data.overview.resolution} by ${dimension}`}
                />
              </section>
              <section>
                <h2>
                  {metricName} by {dimension}
                </h2>
                <div className="tt-share-bar" aria-hidden="true">
                  {series.map((entry) =>
                    entry.total > 0 ? (
                      <span key={entry.key} style={{ flexGrow: entry.total / shape.total, background: entry.color }} />
                    ) : null,
                  )}
                </div>
                {series.map((entry) => (
                  <div key={entry.key} className="tt-share-row">
                    <span>
                      <span className="tt-dot" style={{ background: entry.color }} />
                      {entry.label}
                    </span>
                    <span className="tt-muted">
                      {formatPercent(shape.total > 0 ? entry.total / shape.total : 0)}
                    </span>
                    <span>{formatMetric(metric, entry.total)}</span>
                  </div>
                ))}
              </section>
            </div>
            <CrossTable
              title={`${metricName}: harness × source`}
              table={shape.table}
              metric={metric}
              harnessColors={harnessColors}
              sourceInks={sourceInks}
            />
          </div>
        )}
      </div>
    </main>
  );
}

function CrossTable({
  title,
  table,
  metric,
  harnessColors,
  sourceInks,
}: {
  readonly title: string;
  readonly table: OverviewTable;
  readonly metric: OverviewMetric;
  readonly harnessColors: Record<Harness, string>;
  readonly sourceInks: Record<UsageSource, string>;
}) {
  const amount = (value: number) => (value > 0 ? formatMetric(metric, value) : "–");
  return (
    <section>
      <h2 id="tt-cross-title">{title}</h2>
      <div className="tt-cross">
        <table aria-labelledby="tt-cross-title">
          <thead>
            <tr>
              <th scope="col">Harness</th>
              {table.sources.map((source) => (
                <th key={source} scope="col">
                  <span className="tt-dot" style={{ background: sourceInks[source] }} />
                  {SOURCE_LABELS[source]}
                </th>
              ))}
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.harness}>
                <th scope="row">
                  <span className="tt-dot" style={{ background: harnessColors[row.harness] }} />
                  {PROVIDER_LABELS[row.harness]}
                </th>
                {row.values.map((value, index) => (
                  <td key={table.sources[index]}>{amount(value)}</td>
                ))}
                <td>{amount(row.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
