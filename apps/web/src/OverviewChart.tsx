import type { UsageOverview } from "@token-tally/protocol";
import { formatMetric, formatPeriod, formatTokens } from "paseo-token-tally/ui";
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { axisTicks, type OverviewMetric } from "./overview.js";

export type ChartKind = "line" | "bar";

export interface ChartSeries {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly values: readonly number[];
}

const HEIGHT = 210;
const TOP = 8;
const BASELINE = 184;
const AXIS_WIDTH = 52;
const LABEL_WIDTH = 64;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function formatTick(metric: OverviewMetric, value: number): string {
  return metric === "cost"
    ? `$${value.toLocaleString("en-US", { maximumFractionDigits: 4 })}`
    : formatTokens(value);
}

/** Cost or tokens per period, one line or bar segment per series, with a readout above the plot. */
export function OverviewChart({
  series,
  periods,
  resolution,
  metric,
  kind,
  total,
  label,
}: {
  readonly series: readonly ChartSeries[];
  readonly periods: readonly string[];
  readonly resolution: UsageOverview["resolution"];
  readonly metric: OverviewMetric;
  readonly kind: ChartKind;
  readonly total: number;
  readonly label: string;
}) {
  const [ref, width] = useWidth();
  const [hovered, setHovered] = useState<number | null>(null);
  const active = hovered !== null && hovered < periods.length ? hovered : null;

  const periodTotals = periods.map((_, index) => series.reduce((sum, entry) => sum + (entry.values[index] ?? 0), 0));
  const peak = kind === "bar" ? Math.max(0, ...periodTotals) : Math.max(0, ...series.flatMap((entry) => entry.values));
  const ticks = axisTicks(peak);
  const top = ticks.at(-1) ?? 1;
  const slot = Math.max(0, width - AXIS_WIDTH) / Math.max(1, periods.length);
  const x = (index: number) => AXIS_WIDTH + slot * (index + 0.5);
  const y = (value: number) => BASELINE - (value / top) * (BASELINE - TOP);
  const labelEvery = Math.max(1, Math.ceil(LABEL_WIDTH / Math.max(1, slot)));
  const periodLabel = (index: number) => formatPeriod(resolution, periods[index] ?? "", periods);

  const onKeyDown = (event: KeyboardEvent) => {
    const last = periods.length - 1;
    if (event.key === "ArrowLeft") setHovered(active === null ? last : Math.max(0, active - 1));
    else if (event.key === "ArrowRight") setHovered(active === null ? 0 : Math.min(last, active + 1));
    else if (event.key === "Escape") setHovered(null);
    else return;
    event.preventDefault();
  };

  return (
    <>
      <div className="tt-readout" aria-live="polite">
        <strong>
          {active === null ? formatMetric(metric, total) : formatMetric(metric, periodTotals[active] ?? 0)}
        </strong>{" "}
        <span className="tt-muted">
          {active === null ? `${periodLabel(0)} – ${periodLabel(periods.length - 1)}` : periodLabel(active)}
        </span>
        <div className="tt-readout-series">
          {series.map((entry) => {
            const value = active === null ? null : (entry.values[active] ?? 0);
            return (
              <span key={entry.key}>
                <span className="tt-dot" style={{ background: entry.color }} />
                {entry.label}
                {value === null ? null : ` ${value > 0 ? formatMetric(metric, value) : "–"}`}
              </span>
            );
          })}
        </div>
      </div>
      <div
        ref={ref}
        className="tt-plot"
        role="group"
        tabIndex={0}
        aria-label={`${label}. Use the left and right arrow keys to read each ${resolution}.`}
        onKeyDown={onKeyDown}
        onBlur={() => setHovered(null)}
        onPointerLeave={() => setHovered(null)}
        onPointerMove={(event) => {
          const offset = event.clientX - event.currentTarget.getBoundingClientRect().left - AXIS_WIDTH;
          setHovered(Math.max(0, Math.min(periods.length - 1, Math.floor(offset / slot))));
        }}
      >
        {width > 0 ? (
          <svg width={width} height={HEIGHT} aria-hidden="true">
            {ticks.map((tick) => (
              <g key={tick}>
                <line x1={AXIS_WIDTH} x2={width} y1={y(tick)} y2={y(tick)} stroke="var(--tt-border)" />
                <text x={AXIS_WIDTH - 8} y={y(tick) + 4} textAnchor="end">
                  {tick === 0 ? "0" : formatTick(metric, tick)}
                </text>
              </g>
            ))}
            {periods.map((period, index) =>
              index % labelEvery === 0 && x(index) + LABEL_WIDTH / 2 <= width + slot ? (
                <text key={`${period}:${index}`} x={x(index)} y={HEIGHT - 6} textAnchor="middle">
                  {periodLabel(index)}
                </text>
              ) : null,
            )}
            {active !== null ? (
              <line x1={x(active)} x2={x(active)} y1={TOP} y2={BASELINE} stroke="var(--tt-fg-muted)" />
            ) : null}
            {kind === "line" ? (
              <Lines series={series} x={x} y={y} active={active} />
            ) : (
              <Bars series={series} periods={periods} slot={slot} x={x} y={y} />
            )}
          </svg>
        ) : null}
      </div>
    </>
  );
}

type Scale = (value: number) => number;

function Lines({
  series,
  x,
  y,
  active,
}: {
  readonly series: readonly ChartSeries[];
  readonly x: Scale;
  readonly y: Scale;
  readonly active: number | null;
}) {
  // Drawn last to first, so the first series stays on top where lines overlap.
  return [...series].reverse().map((entry) => (
    <g key={entry.key}>
      <polyline
        points={entry.values.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ")}
        fill="none"
        stroke={entry.color}
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {active !== null && (entry.values[active] ?? 0) > 0 ? (
        <circle
          cx={x(active)}
          cy={y(entry.values[active] ?? 0)}
          r={4}
          fill={entry.color}
          stroke="var(--tt-surface-0)"
          strokeWidth={2}
        />
      ) : null}
    </g>
  ));
}

function Bars({
  series,
  periods,
  slot,
  x,
  y,
}: {
  readonly series: readonly ChartSeries[];
  readonly periods: readonly string[];
  readonly slot: number;
  readonly x: Scale;
  readonly y: Scale;
}) {
  const barWidth = Math.min(28, slot * 0.72);
  return periods.map((period, index) => {
    let below = 0;
    return (
      <g key={`${period}:${index}`}>
        {series.map((entry) => {
          const value = entry.values[index] ?? 0;
          if (value <= 0) return null;
          const bottom = y(below);
          below += value;
          const height = bottom - y(below);
          return (
            <rect
              key={entry.key}
              x={x(index) - barWidth / 2}
              y={y(below)}
              width={barWidth}
              height={Math.max(0.5, height > 4 ? height - 2 : height)}
              rx={height > 4 ? 1.5 : 0}
              fill={entry.color}
            />
          );
        })}
      </g>
    );
  });
}
