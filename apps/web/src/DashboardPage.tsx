import { useCallback, useEffect, useMemo, useState } from "react";
import { View, Text } from "react-native-web";
import { createHubClient, HubClientError } from "@token-tally/hub-client";
import type { DashboardPayload, UsageProvider } from "@token-tally/protocol";
import {
  DEFAULT_DAYPARTS,
  filterBuckets,
  isShown,
  localTimeZone,
  mergeMachineSummaries,
  narrowsSessions,
  NO_FILTER,
  NONE_KEY,
  PlanUsageHistoryChart,
  projectBreakdown,
  PROVIDER_LABELS,
  PROVIDER_ORDER,
  RANGE_OPTIONS,
  sessionsKnown,
  showAll,
  showValue,
  summarizeActivity,
  summarizeUsage,
  UsageOverview,
  usageWindow,
  visibleProviders,
  type DaypartBoundaries,
  type MergedUsageSummary,
  type ModelTotals,
  type ScreenFilter,
  type UsageMetric,
  type UsageRange,
} from "paseo-token-tally/ui";
import { Icon, Modal } from "./shims/paseoUi.js";
import type { PluginTheme } from "./shims/paseoCore.js";
import type { ThemePreference } from "./theme.js";
import { usePwaInstall } from "./pwa.js";
import { resolveEffectiveHubUrl, type WebSettings } from "./settings.js";

type DashboardTab = "cost" | "tokens" | "limits";
type PageSize = 5 | 10 | 20 | 50 | "all";
type BreakdownView = "model" | "project" | "activity" | "time";
type ChartStyle = "bar" | "line";

export interface DashboardPageProps {
  readonly theme: PluginTheme;
  readonly settings: WebSettings;
  readonly onUpdateSettings: (next: WebSettings) => void;
  readonly onOpenWidget: () => void;
}

function formatRelativeSeen(iso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export function DashboardPage({
  theme,
  settings,
  onUpdateSettings,
  onOpenWidget,
}: DashboardPageProps) {
  const [tab, setTab] = useState<DashboardTab>("cost");
  const [range, setRange] = useState<UsageRange>("7d");
  const [quotaDays, setQuotaDays] = useState<7 | 30>(30);
  const [filter, setFilter] = useState<ScreenFilter>(NO_FILTER);
  const [selectedMachineId, setSelectedMachineId] = useState<string | undefined>(undefined);
  const [pageSize, setPageSize] = useState<PageSize>(10);
  const [breakdown, setBreakdown] = useState<BreakdownView>("model");
  const [chartStyle, setChartStyle] = useState<ChartStyle>("bar");
  const [dayparts, setDayparts] = useState<DaypartBoundaries>(DEFAULT_DAYPARTS);
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftHubUrl, setDraftHubUrl] = useState(settings.hubUrl);
  const [draftToken, setDraftToken] = useState(settings.readToken);
  const [draftTheme, setDraftTheme] = useState<ThemePreference>(settings.theme);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1200,
  );

  const pwa = usePwaInstall();
  const timeZone = useMemo(() => localTimeZone(), []);
  const compact = viewportWidth < 760;

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const hubUrl = resolveEffectiveHubUrl(settings.hubUrl);
  const client = useMemo(
    () =>
      createHubClient({
        baseUrl: hubUrl,
        token: settings.readToken || undefined,
        timeoutMs: 15_000,
      }),
    [hubUrl, settings.readToken],
  );

  const fetchDashboard = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      try {
        const res = await client.getDashboard({
          range,
          tz: timeZone,
          machineId: selectedMachineId,
          quotaDays,
        });
        setData(res);
        setError(null);
      } catch (err) {
        if (err instanceof HubClientError) {
          setError({ code: err.code, message: err.message });
        } else {
          setError({
            code: "unknown",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [client, range, timeZone, selectedMachineId, quotaDays],
  );

  useEffect(() => {
    void fetchDashboard(false);
    const timer = setInterval(() => void fetchDashboard(true), 60_000);
    return () => clearInterval(timer);
  }, [fetchDashboard]);

  const visible = useMemo(() => visibleProviders(filter), [filter]);
  const nowMs = useMemo(() => (data ? Date.parse(data.generatedAt) : Date.now()), [data]);

  const mergedSummary: MergedUsageSummary | null = useMemo(() => {
    if (!data) return null;
    if (selectedMachineId) {
      const mSummary = data.perMachine[selectedMachineId] ?? data.summary;
      return mergeMachineSummaries(mSummary, [{ serverId: selectedMachineId, summary: mSummary }]);
    }
    const entries = Object.entries(data.perMachine);
    if (entries.length === 0) {
      return mergeMachineSummaries(data.summary, [{ serverId: "hub", summary: data.summary }]);
    }
    // Use Hub's deduplicated global summary as base when dedupe suppressed duplicates,
    // otherwise attribute buckets to each machine for MachineFilter / detail breakdowns.
    if (data.dedupeNotes.length > 0) {
      return mergeMachineSummaries(data.summary, [{ serverId: "hub", summary: data.summary }]);
    }
    return mergeMachineSummaries(
      data.summary,
      entries.map(([serverId, summary]) => ({ serverId, summary })),
    );
  }, [data, selectedMachineId]);

  const periods = useMemo(
    () => usageWindow(range, new Date(nowMs), timeZone).periods,
    [range, nowMs, timeZone],
  );

  const figures = useMemo(() => {
    if (!mergedSummary) return null;
    const filtered = {
      ...mergedSummary,
      buckets: filterBuckets(mergedSummary.buckets, filter),
    };
    return {
      overview: summarizeUsage(filtered, periods, visible, !narrowsSessions(filter)),
      projects: projectBreakdown(filtered, sessionsKnown(filter)),
      activity: summarizeActivity(mergedSummary, visible, filter),
    };
  }, [mergedSummary, filter, periods, visible]);

  const modelUsageFor = useCallback(
    (model: ModelTotals) => {
      if (!mergedSummary) {
        return summarizeUsage(
          {
            readAt: new Date().toISOString(),
            resolution: range === "24h" ? "hour" : "day",
            timeZone,
            buckets: [],
            projects: {},
            agents: {},
            sources: [],
            pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
            scanDurationMs: 0,
          },
          periods,
          new Set([model.provider]),
          false,
        );
      }
      const buckets = filterBuckets(mergedSummary.buckets, filter).filter(
        (b) => b.provider === model.provider && b.model === model.model,
      );
      return summarizeUsage({ ...mergedSummary, buckets }, periods, new Set([model.provider]), false);
    },
    [mergedSummary, filter, periods, range, timeZone],
  );

  const projectUsageFor = useCallback(
    (projectKey: string) => {
      if (!mergedSummary) {
        return summarizeUsage(
          {
            readAt: new Date().toISOString(),
            resolution: range === "24h" ? "hour" : "day",
            timeZone,
            buckets: [],
            projects: {},
            agents: {},
            sources: [],
            pricing: { status: "cached", fetchedAt: null, knownModels: 0 },
            scanDurationMs: 0,
          },
          periods,
          visible,
          false,
        );
      }
      const buckets = filterBuckets(mergedSummary.buckets, filter).filter(
        (b) => (b.project ?? NONE_KEY) === projectKey,
      );
      return summarizeUsage({ ...mergedSummary, buckets }, periods, visible, false);
    },
    [mergedSummary, filter, periods, visible, range, timeZone],
  );

  const machinesForOverview = useMemo(
    () =>
      (data?.machines ?? []).map((m) => ({
        serverId: m.machineId,
        label: m.machineName,
      })),
    [data],
  );

  const openSettings = () => {
    setDraftHubUrl(settings.hubUrl);
    setDraftToken(settings.readToken);
    setDraftTheme(settings.theme);
    setSettingsOpen(true);
  };

  const saveSettingsModal = () => {
    onUpdateSettings({
      hubUrl: draftHubUrl.trim(),
      readToken: draftToken.trim(),
      theme: draftTheme,
    });
    setSettingsOpen(false);
  };

  const toggleProvider = (provider: UsageProvider) => {
    const shown = isShown(filter, "providers", provider);
    setFilter((prev) => showValue(prev, "providers", provider, !shown));
  };

  const toggleAllProviders = () => {
    const all = filter.providers.length === 0;
    setFilter((prev) => showAll(prev, "providers", PROVIDER_ORDER, !all));
  };

  const cycleTheme = () => {
    const order: ThemePreference[] = ["system", "dark", "light"];
    const next = order[(order.indexOf(settings.theme) + 1) % order.length]!;
    onUpdateSettings({ ...settings, theme: next });
  };

  const onlineCount = data?.machines.filter((m) => m.online).length ?? 0;
  const totalMachines = data?.machines.length ?? 0;

  return (
    <div style={{ minHeight: "100vh", background: theme.colors.surface0, color: theme.colors.foreground }}>
      {/* Top sticky header */}
      <header
        style={{
          position: "sticky",
          top: 0,
          zIndex: 50,
          borderBottom: `1px solid ${theme.colors.border}`,
          background: theme.mode === "dark" ? "rgba(9, 9, 11, 0.86)" : "rgba(255, 255, 255, 0.88)",
          backdropFilter: "blur(12px)",
        }}
      >
        <div
          style={{
            maxWidth: 1120,
            margin: "0 auto",
            padding: compact ? "10px 12px" : "12px 24px",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          {/* Brand + status */}
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <img
              src="/icons/icon.svg"
              alt="Token Tally"
              width={26}
              height={26}
              style={{ borderRadius: 6 }}
            />
            <div style={{ display: "flex", flexDirection: "column" }}>
              <span style={{ fontWeight: 600, fontSize: 15, letterSpacing: "-0.01em" }}>
                Token Tally
              </span>
              <span style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {totalMachines > 0
                  ? `${onlineCount}/${totalMachines} machines online · ${timeZone}`
                  : `Hub · ${timeZone}`}
              </span>
            </div>
          </div>

          {/* Primary controls */}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {/* Tab switcher */}
            <div
              style={{
                display: "inline-flex",
                padding: 2,
                borderRadius: 8,
                background: theme.colors.surface2,
                border: `1px solid ${theme.colors.border}`,
              }}
            >
              {(
                [
                  { id: "cost", label: "Cost" },
                  { id: "tokens", label: "Tokens" },
                  { id: "limits", label: "Plan Limits" },
                ] as const
              ).map((item) => {
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: 6,
                      border: "none",
                      background: active ? theme.colors.surface0 : "transparent",
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontWeight: active ? 600 : 500,
                      fontSize: 12,
                      cursor: "pointer",
                      boxShadow: active ? "0 1px 2px rgba(0,0,0,0.18)" : "none",
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            {/* Range selector (for Cost / Tokens) */}
            {tab !== "limits" ? (
              <div
                style={{
                  display: "inline-flex",
                  padding: 2,
                  borderRadius: 8,
                  background: theme.colors.surface2,
                  border: `1px solid ${theme.colors.border}`,
                }}
              >
                {RANGE_OPTIONS.map((opt) => {
                  const active = range === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setRange(opt.value)}
                      style={{
                        padding: "4px 8px",
                        borderRadius: 6,
                        border: "none",
                        background: active ? theme.colors.surface0 : "transparent",
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontWeight: active ? 600 : 500,
                        fontSize: 12,
                        cursor: "pointer",
                      }}
                    >
                      {opt.value}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Action buttons */}
            <button
              type="button"
              className="tt-btn"
              onClick={() => void fetchDashboard(true)}
              title="Refresh"
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
              {!compact ? <span>{refreshing ? "Syncing…" : "Refresh"}</span> : null}
            </button>

            <button
              type="button"
              className="tt-btn"
              onClick={onOpenWidget}
              title="Open embeddable widget view (/widget)"
            >
              <Icon name="LayoutGrid" size={14} color={theme.colors.foregroundMuted} />
              {!compact ? <span>Widget</span> : null}
            </button>

            <button
              type="button"
              className="tt-btn"
              onClick={cycleTheme}
              title={`Theme: ${settings.theme}`}
            >
              <Icon
                name={theme.mode === "dark" ? "Moon" : "Sun"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
            </button>

            {pwa.canInstall ? (
              <button
                type="button"
                className="tt-btn tt-btn-primary"
                onClick={() => void pwa.install()}
                title="Install Token Tally as an app (PWA)"
              >
                <Icon name="Download" size={14} color="#ffffff" />
                <span>Install</span>
              </button>
            ) : null}

            <button
              type="button"
              className="tt-btn"
              onClick={openSettings}
              title="Hub connection & token settings"
            >
              <Icon name="Settings" size={14} color={theme.colors.foregroundMuted} />
            </button>
          </div>
        </div>

        {/* Machine + Provider filter strip */}
        {data && data.machines.length > 0 ? (
          <div
            style={{
              maxWidth: 1120,
              margin: "0 auto",
              padding: compact ? "0 12px 10px" : "0 24px 10px",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
            }}
          >
            {data.machines.length > 1 ? (
              <>
                <button
                  type="button"
                  className={`tt-pill ${selectedMachineId === undefined ? "tt-pill-active" : ""}`}
                  onClick={() => setSelectedMachineId(undefined)}
                >
                  <Icon name="Server" size={12} />
                  <span>All machines ({data.machines.length})</span>
                </button>
                {data.machines.map((m) => (
                  <button
                    key={m.machineId}
                    type="button"
                    className={`tt-pill ${selectedMachineId === m.machineId ? "tt-pill-active" : ""}`}
                    onClick={() =>
                      setSelectedMachineId((prev) =>
                        prev === m.machineId ? undefined : m.machineId,
                      )
                    }
                  >
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        background: m.online
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                      }}
                    />
                    <span>{m.machineName}</span>
                  </button>
                ))}
                <span style={{ width: 1, height: 16, background: theme.colors.border, margin: "0 4px" }} />
              </>
            ) : null}

            <button
              type="button"
              className={`tt-pill ${filter.providers.length === 0 ? "tt-pill-active" : ""}`}
              onClick={toggleAllProviders}
            >
              All providers
            </button>
            {PROVIDER_ORDER.map((provider) => {
              const active = isShown(filter, "providers", provider);
              return (
                <button
                  key={provider}
                  type="button"
                  className={`tt-pill ${active && filter.providers.length > 0 ? "tt-pill-active" : ""}`}
                  style={{ opacity: active ? 1 : 0.45 }}
                  onClick={() => toggleProvider(provider)}
                >
                  {PROVIDER_LABELS[provider]}
                </button>
              );
            })}
          </div>
        ) : null}
      </header>

      {/* Main content */}
      <main
        style={{
          maxWidth: 1120,
          margin: "0 auto",
          padding: compact ? "16px 12px 48px" : "24px 24px 64px",
        }}
      >
        {error?.code === "auth" ? (
          <div
            style={{
              maxWidth: 460,
              margin: "48px auto",
              padding: 24,
              borderRadius: 12,
              border: `1px solid ${theme.colors.border}`,
              background: theme.colors.surface1,
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 16 }}>
              <Icon name="Key" size={18} color={theme.colors.accent} />
              <span>Read-Only Hub Token Required</span>
            </div>
            <p style={{ margin: 0, fontSize: 13, color: theme.colors.foregroundMuted, lineHeight: 1.5 }}>
              This Hub protects dashboard endpoints with <code>HUB_READ_TOKEN</code>. Enter your
              read-only token below (stored locally in this browser).
            </p>
            <input
              type="password"
              className="tt-input"
              placeholder="Paste HUB_READ_TOKEN…"
              value={draftToken}
              onChange={(e) => setDraftToken(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  onUpdateSettings({ ...settings, readToken: draftToken.trim() });
                }
              }}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="tt-btn tt-btn-primary"
                onClick={() => onUpdateSettings({ ...settings, readToken: draftToken.trim() })}
              >
                Connect
              </button>
            </div>
          </div>
        ) : error ? (
          <div
            style={{
              padding: 16,
              borderRadius: 10,
              border: `1px solid ${theme.colors.statusDanger}`,
              background: theme.colors.surface1,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div style={{ fontSize: 13 }}>
              <strong>Could not reach Hub ({hubUrl}):</strong> {error.message}
            </div>
            <button type="button" className="tt-btn" onClick={openSettings}>
              Configure Hub
            </button>
          </div>
        ) : loading && !data ? (
          <div
            style={{
              height: 260,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: theme.colors.foregroundMuted,
              fontSize: 14,
            }}
          >
            Loading usage data…
          </div>
        ) : data && data.machines.length === 0 ? (
          <div
            style={{
              maxWidth: 640,
              margin: "36px auto",
              padding: 24,
              borderRadius: 12,
              border: `1px solid ${theme.colors.border}`,
              background: theme.colors.surface1,
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <h2 style={{ margin: 0, fontSize: 18 }}>No machines have synced yet</h2>
            <p style={{ margin: 0, fontSize: 13, color: theme.colors.foregroundMuted, lineHeight: 1.55 }}>
              Hub is running and ready. Start the collector agent on one or more machines to begin
              pushing UTC hourly usage, activity, and plan quota history:
            </p>
            <pre className="tt-code">
{`pnpm --filter @token-tally/agent start -- \\
  --hub-url ${hubUrl} \\
  --token <HUB_INGEST_TOKEN>`}
            </pre>
          </div>
        ) : data && figures ? (
          <View style={{ gap: 24 }}>
            {tab === "limits" ? (
              <>
                <PlanUsageHistoryChart
                  theme={theme}
                  compact={compact}
                  series={data.quotaHistory.series}
                  visible={visible}
                  days={quotaDays}
                  onDaysChange={setQuotaDays}
                  now={nowMs}
                />

                {/* Connected Fleet & Deduplication Status */}
                <div
                  style={{
                    borderRadius: 12,
                    border: `1px solid ${theme.colors.border}`,
                    background: theme.colors.surface1,
                    padding: 16,
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontWeight: 600, fontSize: 14 }}>Connected Machines</span>
                    <span style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                      {onlineCount} online / {totalMachines} total
                    </span>
                  </div>
                  <div style={{ display: "grid", gap: 8 }}>
                    {data.machines.map((m) => (
                      <div
                        key={m.machineId}
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "10px 12px",
                          borderRadius: 8,
                          border: `1px solid ${theme.colors.border}`,
                          background: theme.colors.surface0,
                          fontSize: 12,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: 999,
                              background: m.online
                                ? theme.colors.statusSuccess
                                : theme.colors.foregroundMuted,
                            }}
                          />
                          <strong style={{ fontSize: 13 }}>{m.machineName}</strong>
                          <span style={{ color: theme.colors.foregroundMuted }}>
                            ({m.machineId}
                            {m.platform ? ` · ${m.platform}` : ""})
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 12, color: theme.colors.foregroundMuted }}>
                          <span>{m.providers.map((p) => PROVIDER_LABELS[p]).join(", ") || "no providers"}</span>
                          <span>seq #{m.lastSeq}</span>
                          <span>seen {formatRelativeSeen(m.lastSeenAt, nowMs)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                  {data.dedupeNotes.length > 0 ? (
                    <div
                      style={{
                        fontSize: 12,
                        color: theme.colors.foregroundMuted,
                        borderTop: `1px solid ${theme.colors.border}`,
                        paddingTop: 10,
                      }}
                    >
                      {data.dedupeNotes.map((note, idx) => (
                        <div key={idx}>• {note}</div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <UsageOverview
                  theme={theme}
                  compact={compact}
                  overview={figures.overview}
                  projects={figures.projects}
                  activity={figures.activity}
                  machines={machinesForOverview}
                  metric={tab as UsageMetric}
                  resolution={data.resolution}
                  range={range}
                  filter={filter}
                  pageSize={pageSize}
                  onPageSizeChange={(next) => setPageSize(next as PageSize)}
                  breakdown={breakdown}
                  onBreakdownChange={(next) => setBreakdown(next as BreakdownView)}
                  chartStyle={chartStyle}
                  onChartStyleChange={(next) => setChartStyle(next as ChartStyle)}
                  dayparts={dayparts}
                  onDaypartsChange={setDayparts}
                  notices={data.dedupeNotes}
                  modelUsage={modelUsageFor}
                  projectUsage={projectUsageFor}
                />

                {/* Inline Plan Usage History Preview below Overview when quota series exist */}
                {data.quotaHistory.series.length > 0 ? (
                  <View style={{ marginTop: 8 }}>
                    <PlanUsageHistoryChart
                      theme={theme}
                      compact={compact}
                      series={data.quotaHistory.series}
                      visible={visible}
                      days={quotaDays}
                      onDaysChange={setQuotaDays}
                      now={nowMs}
                    />
                  </View>
                ) : null}
              </>
            )}
          </View>
        ) : null}
      </main>

      {/* Connection & Preferences Modal */}
      <Modal
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        title="Hub Settings"
        icon={<Icon name="Settings" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
            <span style={{ color: theme.colors.foregroundMuted }}>
              Hub Base URL (leave blank to use current origin: {window.location.origin})
            </span>
            <input
              type="url"
              className="tt-input"
              placeholder="http://127.0.0.1:8787"
              value={draftHubUrl}
              onChange={(e) => setDraftHubUrl(e.target.value)}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
            <span style={{ color: theme.colors.foregroundMuted }}>
              Read-Only Bearer Token (<code>HUB_READ_TOKEN</code>)
            </span>
            <input
              type="password"
              className="tt-input"
              placeholder="Optional on loopback; required for remote Hub"
              value={draftToken}
              onChange={(e) => setDraftToken(e.target.value)}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
            <span style={{ color: theme.colors.foregroundMuted }}>Theme</span>
            <div style={{ display: "flex", gap: 8 }}>
              {(["system", "dark", "light"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`tt-pill ${draftTheme === mode ? "tt-pill-active" : ""}`}
                  onClick={() => setDraftTheme(mode)}
                >
                  {mode[0]!.toUpperCase() + mode.slice(1)}
                </button>
              ))}
            </div>
          </label>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
            <button type="button" className="tt-btn" onClick={() => setSettingsOpen(false)}>
              Cancel
            </button>
            <button type="button" className="tt-btn tt-btn-primary" onClick={saveSettingsModal}>
              Save
            </button>
          </div>
        </Modal.Content>
      </Modal>
    </div>
  );
}
