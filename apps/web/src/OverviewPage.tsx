import type { UsageSource } from "@token-tally/protocol";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  type DayRange,
  formatMetric,
  formatPercent,
  formatPeriod,
  localTimeZone,
  missingUsageNote,
  PAGE_MAX_WIDTH,
  PROVIDER_LABELS,
  providerColors,
  ProviderMark,
  rangeKey,
  retentionShortfall,
  Segmented,
  SeriesChart,
  type UsageRange,
  UsageRangeControl,
  usageWindow,
} from "paseo-token-tally/ui";
import { type CSSProperties, useMemo, useState } from "react";
import { type HubConnection, LoadingScreen } from "./HubShell.js";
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

const OTHER_METRIC = { cost: "tokens", tokens: "cost" } as const;

const PAGE_STYLE = { "--tt-page-max": `${PAGE_MAX_WIDTH}px` } as CSSProperties;

/** Usage of every machine, split by harness and by the app each session was started from. */
export function OverviewPage({ theme, client, machines, compact }: HubConnection & { readonly theme: PluginTheme }) {
  const [range, setRange] = useState<UsageRange>("30d");
  const [customDays, setCustomDays] = useState<DayRange | null>(null);
  const [metric, setMetric] = useState<OverviewMetric>("cost");
  const [dimension, setDimension] = useState<OverviewDimension>("source");
  const [chart, setChart] = useState<(typeof CHARTS)[number]["value"]>("line");

  const usage = useQuery({
    queryKey: ["hub-overview", client, rangeKey(range)],
    queryFn: async () => {
      const { input, periods, historyDays } = usageWindow(range, new Date(), localTimeZone());
      const missingDays = retentionShortfall([machines.retentionDays], historyDays.shown);
      return { periods, missingDays, overview: await client.getUsageOverview(input) };
    },
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  const view = useMemo(() => {
    if (!usage.data) return null;
    const { overview, periods } = usage.data;
    const harnessColors = providerColors(theme);
    const sourceInks = sourceColors(theme);
    const shape = shapeOverview(overview.buckets, periods, metric, dimension);
    const other = shapeOverview(overview.buckets, periods, OTHER_METRIC[metric], dimension);
    return {
      shape,
      series: shape.series.map((entry, index) => ({
        ...entry,
        ...(entry.key in SOURCE_LABELS
          ? { label: SOURCE_LABELS[entry.key as UsageSource], color: sourceInks[entry.key as UsageSource] }
          : {
              label: PROVIDER_LABELS[entry.key as Harness],
              color: harnessColors[entry.key as Harness],
              mark: <ProviderMark provider={entry.key as Harness} size={12} theme={theme} />,
            }),
        otherTotal: other.series[index]?.total ?? 0,
      })),
      span: [periods[0], periods.at(-1)]
        .map((period) => formatPeriod(overview.resolution, period ?? "", periods))
        .join(" – "),
    };
  }, [usage.data, metric, dimension, theme]);
  const metricName = metric === "cost" ? "Cost" : "Tokens";

  return (
    <main className="tt-overview" style={PAGE_STYLE}>
      <div className="tt-overview-toolbar">
        <Segmented theme={theme} label="Split by" options={DIMENSIONS} value={dimension} onChange={setDimension} />
        <UsageRangeControl
          theme={theme}
          compact={compact}
          value={range}
          remembered={customDays}
          timeZone={localTimeZone()}
          onChange={(next) => {
            setRange(next);
            if (typeof next !== "string") setCustomDays(next);
          }}
        />
        <Segmented theme={theme} label="Metric" options={METRICS} value={metric} onChange={setMetric} />
      </div>
      <div className="tt-overview-body">
        {usage.error ? (
          <div role="alert" className="tt-overview-error">
            <span>Usage could not be read: {usage.error.message}</span>
            <button type="button" className="tt-btn" onClick={() => void usage.refetch()}>
              Try again
            </button>
          </div>
        ) : null}

        {usage.data?.missingDays ? (
          <p className="tt-muted">{missingUsageNote(usage.data.missingDays)}</p>
        ) : null}

        {!view || !usage.data ? (
          usage.error ? null : <LoadingScreen theme={theme} />
        ) : view.series.length === 0 ? (
          <p className="tt-muted">No usage in this time range.</p>
        ) : (
          <div className={usage.isPlaceholderData ? "tt-stale" : undefined}>
            <div className="tt-hero">
              <section aria-label={`${metricName} by ${dimension}`}>
                <div className="tt-headline">{formatMetric(metric, view.shape.total)}</div>
                <div className="tt-label">{metric === "cost" ? `${view.span} · API estimate` : view.span}</div>
                {view.series.map((entry) => (
                  <div key={entry.key} className="tt-hero-row">
                    <span>
                      <span className="tt-dot" style={{ background: entry.color }} />
                      {dimension === "harness" ? (
                        <ProviderMark provider={entry.key as Harness} size={16} theme={theme} />
                      ) : null}
                      {entry.label}
                    </span>
                    <strong>{formatMetric(metric, entry.total)}</strong>
                    <span className="tt-label">
                      {formatPercent(view.shape.total > 0 ? entry.total / view.shape.total : 0)} of{" "}
                      {metricName.toLowerCase()} · {formatMetric(OTHER_METRIC[metric], entry.otherTotal)}
                      {metric === "cost" ? " tokens" : ""}
                    </span>
                  </div>
                ))}
              </section>
              <section>
                <div className="tt-hero-chart">
                  <h2>
                    {usage.data.overview.resolution === "hour" ? "Hourly" : "Daily"}{" "}
                    {metric === "cost" ? "cost" : "processed tokens"}
                  </h2>
                  <Segmented theme={theme} label="Chart style" options={CHARTS} value={chart} onChange={setChart} />
                </div>
                <SeriesChart
                  theme={theme}
                  periods={usage.data.periods}
                  series={view.series}
                  metric={metric}
                  resolution={usage.data.overview.resolution}
                  chartStyle={chart}
                  widthCacheKey="hub-overview"
                  resetKey={rangeKey(range)}
                />
              </section>
            </div>
            <CrossTable
              title={`${metricName}: harness × source`}
              table={view.shape.table}
              metric={metric}
              theme={theme}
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
  theme,
}: {
  readonly title: string;
  readonly table: OverviewTable;
  readonly metric: OverviewMetric;
  readonly theme: PluginTheme;
}) {
  const sourceInks = sourceColors(theme);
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
                  <span className="tt-cell-name">
                    <ProviderMark provider={row.harness} size={16} theme={theme} />
                    {PROVIDER_LABELS[row.harness]}
                  </span>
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
