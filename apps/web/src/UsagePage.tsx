import { createHubClient } from "@token-tally/hub-client";
import { useQuery } from "@tanstack/react-query";
import { UsageBackendContext, UsageScreen } from "paseo-token-tally/ui";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { HubHeader } from "./HubHeader.js";
import { hubUsageBackend } from "./hubBackend.js";
import { resolveEffectiveHubUrl, type WebSettings } from "./settings.js";
import type { PluginTheme } from "./shims/paseoCore.js";

const COMPACT_QUERY = "(max-width: 767px)";
const HOST = { id: "hub", label: "Hub" } as const;
const NO_PARAMS = {};

function useCompact(): boolean {
  const [compact, setCompact] = useState(() => window.matchMedia?.(COMPACT_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(COMPACT_QUERY);
    if (!query) return;
    const onChange = () => setCompact(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return compact;
}

function ConnectionForm({
  theme,
  settings,
  message,
  onSave,
}: {
  readonly theme: PluginTheme;
  readonly settings: WebSettings;
  readonly message: string;
  readonly onSave: (next: WebSettings) => void;
}) {
  const [hubUrl, setHubUrl] = useState(settings.hubUrl);
  const [readToken, setReadToken] = useState(settings.readToken);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave({ ...settings, hubUrl: hubUrl.trim(), readToken: readToken.trim() });
      }}
      style={{
        maxWidth: 420,
        margin: "15vh auto 0",
        padding: 20,
        display: "flex",
        flexDirection: "column",
        gap: 12,
        color: theme.colors.foreground,
      }}
    >
      <div style={{ fontWeight: 600, fontSize: 16 }}>Connect to the Hub</div>
      <div style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{message}</div>
      <input
        className="tt-input"
        placeholder={window.location.origin}
        aria-label="Hub URL"
        value={hubUrl}
        onChange={(event) => setHubUrl(event.target.value)}
      />
      <input
        className="tt-input"
        type="password"
        placeholder="Read token (HUB_READ_TOKEN)"
        aria-label="Read token"
        value={readToken}
        onChange={(event) => setReadToken(event.target.value)}
      />
      <button type="submit" className="tt-btn tt-btn-primary" style={{ alignSelf: "flex-start" }}>
        Connect
      </button>
    </form>
  );
}

function LoadingScreen({ theme }: { readonly theme: PluginTheme }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 150);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        minHeight: "60dvh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
        color: theme.colors.foregroundMuted,
        fontSize: 13,
      }}
    >
      <div className="tt-spinner" aria-hidden="true" />
      <span>Loading usage…</span>
    </div>
  );
}

/** The plugin's Usage screen, fed from the Hub. */
export function UsagePage({
  theme,
  settings,
  onUpdateSettings,
  onOpenWidget,
}: {
  readonly theme: PluginTheme;
  readonly settings: WebSettings;
  readonly onUpdateSettings: (next: WebSettings) => void;
  readonly onOpenWidget: () => void;
}) {
  const compact = useCompact();
  const client = useMemo(
    () =>
      createHubClient({
        baseUrl: resolveEffectiveHubUrl(settings.hubUrl),
        token: settings.readToken || undefined,
      }),
    [settings.hubUrl, settings.readToken],
  );
  const machines = useQuery({
    queryKey: ["hub-machines", settings.hubUrl, settings.readToken],
    queryFn: () => client.getMachines(),
    staleTime: 60_000,
    retry: false,
  });
  const backend = useMemo(
    () => (machines.data ? hubUsageBackend(client, machines.data) : null),
    [client, machines.data],
  );
  const layout = useMemo(() => ({ compact, platform: "web" }), [compact]);

  const header = (
    <HubHeader
      theme={theme}
      compact={compact}
      settings={settings}
      onUpdateSettings={onUpdateSettings}
      onOpenWidget={onOpenWidget}
    />
  );

  let body: ReactNode;
  if (machines.error) {
    body = (
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        <ConnectionForm
          theme={theme}
          settings={settings}
          message={machines.error.message}
          onSave={onUpdateSettings}
        />
      </div>
    );
  } else if (!backend) {
    body = (
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        <LoadingScreen theme={theme} />
      </div>
    );
  } else {
    body = (
      <UsageBackendContext.Provider value={backend}>
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
          <UsageScreen theme={theme} layout={layout} host={HOST} openScreen={() => {}} params={NO_PARAMS} />
        </div>
      </UsageBackendContext.Provider>
    );
  }

  return (
    <div style={{ height: "100dvh", overflow: "hidden", display: "flex", flexDirection: "column" }}>
      {header}
      {body}
    </div>
  );
}
