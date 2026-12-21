import { useCallback, useEffect, useMemo, useState } from "react";
import { createHubClient, HubClientError } from "@token-tally/hub-client";
import type { QuotaWindowSeries, WidgetPayload } from "@token-tally/protocol";
import {
  formatTokens,
  formatUsd,
  localTimeZone,
  PROVIDER_LABELS,
} from "paseo-token-tally/ui";
import type { PluginTheme } from "./shims/paseoCore.js";
import { resolveEffectiveHubUrl, type WebSettings } from "./settings.js";

export interface WidgetPageProps {
  readonly theme: PluginTheme;
  readonly settings: WebSettings;
  readonly transparent: boolean;
  readonly tokenOverride?: string;
  readonly hubUrlOverride?: string;
}

function formatResetCountdown(nextResetAtMs: number | null, nowMs: number): string {
  if (nextResetAtMs === null) return "—";
  const diffMin = Math.max(0, Math.round((nextResetAtMs - nowMs) / 60_000));
  if (diffMin < 60) return `in ${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  if (hours < 48) return `in ${hours}h ${diffMin % 60}m`;
  const days = Math.floor(hours / 24);
  return `in ${days}d ${hours % 24}h`;
}

function MiniQuotaChart({
  series,
  theme,
  nowMs,
}: {
  readonly series: QuotaWindowSeries;
  readonly theme: PluginTheme;
  readonly nowMs: number;
}) {
  const bars = series.bars.slice(-36);
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "10px 12px",
        borderRadius: 10,
        border: `1px solid ${theme.colors.border}`,
        background: theme.mode === "dark" ? "rgba(39, 33, 57, 0.75)" : "rgba(240, 239, 242, 0.85)",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 }}>
          <span style={{ fontWeight: 600, fontSize: 12, whiteSpace: "nowrap" }}>
            {PROVIDER_LABELS[series.provider]} · {series.windowLabel}
          </span>
          <span
            style={{
              fontSize: 11,
              color: theme.colors.foregroundMuted,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {series.accountLabel}
          </span>
        </div>
        <span style={{ fontWeight: 700, fontSize: 13, fontVariantNumeric: "tabular-nums" }}>
          {series.currentRemainingPct === null ? "—" : `${Math.round(series.currentRemainingPct)}%`}
        </span>
      </div>

      {/* Drawdown bars + vertical dashed Reset markers */}
      <div
        style={{
          position: "relative",
          height: 52,
          display: "flex",
          alignItems: "flex-end",
          gap: 2,
          paddingTop: 4,
          borderBottom: `1px solid ${theme.colors.border}`,
        }}
      >
        {bars.map((bar, idx) => {
          const pct = bar.remainingPct;
          const heightPct = pct === null ? 0 : Math.max(4, pct);
          return (
            <div
              key={idx}
              style={{
                position: "relative",
                flex: 1,
                height: "100%",
                display: "flex",
                alignItems: "flex-end",
              }}
              title={
                pct === null
                  ? "No sample"
                  : `${Math.round(pct)}% remaining${bar.hasReset ? " (Reset)" : ""}`
              }
            >
              {bar.hasReset ? (
                <span
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    bottom: 0,
                    borderLeft: `1px dashed ${theme.colors.foregroundMuted}`,
                    opacity: 0.8,
                    pointerEvents: "none",
                  }}
                />
              ) : null}
              {pct !== null ? (
                <div
                  style={{
                    width: "100%",
                    height: `${heightPct}%`,
                    borderRadius: "2px 2px 0 0",
                    background: theme.colors.accent,
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <span>
          Reset:{" "}
          {series.mostRecentResetAtMs
            ? new Date(series.mostRecentResetAtMs).toLocaleDateString(undefined, {
                month: "short",
                day: "numeric",
              })
            : "—"}
        </span>
        <span>Next {formatResetCountdown(series.nextResetAtMs, nowMs)}</span>
      </div>
    </div>
  );
}

/**
 * Compact, frameless widget surface designed for BeWidgets WebView2 embedding and standalone preview.
 * Consumes ONLY the read-only `/api/v1/widget` endpoint.
 */
export function WidgetPage({
  theme,
  settings,
  transparent,
  tokenOverride,
  hubUrlOverride,
}: WidgetPageProps) {
  const [data, setData] = useState<WidgetPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  const timeZone = useMemo(() => localTimeZone(), []);
  const hubUrl = resolveEffectiveHubUrl(hubUrlOverride ?? settings.hubUrl);
  const token = tokenOverride ?? (settings.readToken || undefined);

  const client = useMemo(
    () => createHubClient({ baseUrl: hubUrl, token, timeoutMs: 12_000 }),
    [hubUrl, token],
  );

  const refresh = useCallback(async () => {
    try {
      const res = await client.getWidget({ tz: timeZone, quotaDays: 30 });
      setData(res);
      setError(null);
    } catch (err) {
      setError(
        err instanceof HubClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err),
      );
    }
  }, [client, timeZone]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const nowMs = data ? Date.parse(data.generatedAt) : Date.now();
  const maxDailyCost = useMemo(
    () => Math.max(0.01, ...(data?.dailyTrend.map((d) => d.costUsd) ?? [0])),
    [data],
  );

  const cardBg = transparent
    ? theme.mode === "dark"
      ? "rgba(29, 25, 41, 0.72)"
      : "rgba(248, 247, 249, 0.76)"
    : theme.colors.surface0;

  return (
    <div
      style={{
        minHeight: "100vh",
        padding: 12,
        background: transparent ? "transparent" : theme.colors.surface0,
        color: theme.colors.foreground,
      }}
    >
      <div
        style={{
          maxWidth: 460,
          margin: "0 auto",
          borderRadius: 14,
          border: `1px solid ${theme.colors.border}`,
          background: cardBg,
          backdropFilter: transparent ? "blur(16px)" : undefined,
          padding: 14,
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {/* Header strip */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: 999,
                background: error
                  ? theme.colors.statusDanger
                  : (data?.machinesOnline ?? 0) > 0
                    ? theme.colors.statusSuccess
                    : theme.colors.foregroundMuted,
              }}
            />
            <span style={{ fontWeight: 600, fontSize: 12, letterSpacing: "-0.01em" }}>
              Token Tally
            </span>
          </div>
          <span style={{ fontSize: 11, color: theme.colors.foregroundMuted, fontVariantNumeric: "tabular-nums" }}>
            {data ? `${data.machinesOnline}/${data.machinesTotal} online` : "Connecting…"}
          </span>
        </div>

        {error ? (
          <div style={{ fontSize: 12, color: theme.colors.statusDanger }}>{error}</div>
        ) : !data ? (
          <div style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>Loading…</div>
        ) : (
          <>
            {/* Key spend & token counters */}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
              {[
                { label: "Today", period: data.today },
                { label: "7 Days", period: data.last7d },
                { label: "30 Days", period: data.last30d },
              ].map(({ label, period }) => (
                <div
                  key={label}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 10,
                    border: `1px solid ${theme.colors.border}`,
                    background:
                      theme.mode === "dark" ? "rgba(39, 33, 57, 0.75)" : "rgba(240, 239, 242, 0.85)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  <span style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>{label}</span>
                  <span style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                    {formatUsd(period.costUsd)}
                  </span>
                  <span style={{ fontSize: 11, color: theme.colors.foregroundMuted, fontVariantNumeric: "tabular-nums" }}>
                    {formatTokens(period.totalTokens)}
                  </span>
                </div>
              ))}
            </div>

            {/* 14-day spend sparkline */}
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 11,
                  color: theme.colors.foregroundMuted,
                }}
              >
                <span>14-day trend</span>
                <span>{data.topProviders.map((p) => `${PROVIDER_LABELS[p.provider]} ${p.sharePct}%`).slice(0, 2).join(" · ")}</span>
              </div>
              <div style={{ height: 34, display: "flex", alignItems: "flex-end", gap: 3 }}>
                {data.dailyTrend.map((d) => {
                  const pct = d.costUsd > 0 ? Math.max(10, (d.costUsd / maxDailyCost) * 100) : 4;
                  return (
                    <div
                      key={d.date}
                      title={`${d.date}: ${formatUsd(d.costUsd)} (${formatTokens(d.totalTokens)})`}
                      style={{
                        flex: 1,
                        height: `${pct}%`,
                        borderRadius: 2,
                        background:
                          d.costUsd > 0 ? theme.colors.accent : theme.colors.surface3,
                        opacity: d.costUsd > 0 ? 0.9 : 0.45,
                      }}
                    />
                  );
                })}
              </div>
            </div>

            {/* Recent plan usage mini chart(s) */}
            {data.quotaSeries.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {data.quotaSeries.slice(0, 2).map((series) => (
                  <MiniQuotaChart
                    key={`${series.provider}:${series.accountKey}:${series.windowId}`}
                    series={series}
                    theme={theme}
                    nowMs={nowMs}
                  />
                ))}
              </div>
            ) : null}

            {/* 7-day activity chips */}
            {data.activityLast7d.totalCalls > 0 ? (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 6,
                  fontSize: 11,
                  color: theme.colors.foregroundMuted,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <span>Tools: {data.activityLast7d.byKind.tool}</span>
                <span>·</span>
                <span>MCP: {data.activityLast7d.byKind.mcp}</span>
                <span>·</span>
                <span>Skills: {data.activityLast7d.byKind.skill}</span>
                <span>·</span>
                <span>Subagents: {data.activityLast7d.byKind.subagent}</span>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
