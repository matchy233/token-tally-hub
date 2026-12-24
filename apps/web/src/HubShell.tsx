import type { MachinesPayload } from "@token-tally/protocol";
import { createHubClient, type HubClient } from "@token-tally/hub-client";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { HubHeader, type HubHeaderProps } from "./HubHeader.js";
import { resolveEffectiveHubUrl, type WebSettings } from "./settings.js";
import type { PluginTheme } from "./shims/paseoCore.js";

const COMPACT_QUERY = "(max-width: 767px)";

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

export function LoadingScreen({ theme }: { readonly theme: PluginTheme }) {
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

export interface HubConnection {
  readonly client: HubClient;
  readonly machines: MachinesPayload;
  readonly compact: boolean;
}

/** Header plus connection handling; `children` renders once the Hub has answered. */
export function HubShell({
  children,
  ...header
}: Omit<HubHeaderProps, "compact"> & {
  readonly children: (hub: HubConnection) => ReactNode;
}) {
  const { theme, settings, onUpdateSettings } = header;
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
  } else if (!machines.data) {
    body = (
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        <LoadingScreen theme={theme} />
      </div>
    );
  } else {
    body = children({ client, machines: machines.data, compact });
  }

  return (
    <div style={{ height: "100dvh", overflow: "hidden", display: "flex", flexDirection: "column" }}>
      <HubHeader {...header} compact={compact} />
      {body}
    </div>
  );
}
