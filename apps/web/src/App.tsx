import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { HubShell } from "./HubShell.js";
import { loadWebSettings, saveWebSettings, type WebSettings } from "./settings.js";
import {
  applyThemeCssVars,
  resolveTheme,
  resolveThemePreference,
  stripThemeQueryParam,
} from "./theme.js";
import { UsagePage } from "./UsagePage.js";
import { WidgetPage } from "./WidgetPage.js";

declare global {
  interface Window {
    __TOKEN_TALLY_WIDGET_TOKEN__?: string;
    __TOKEN_TALLY_WIDGET_HUB_URL__?: string;
  }
}

const queryClient = new QueryClient();

export function App() {
  const [settings, setSettings] = useState<WebSettings>(() => loadWebSettings());
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);
  const [search, setSearch] = useState<string>(() => window.location.search);
  const [systemTick, setSystemTick] = useState(0);
  const [hostBridgeTick, setHostBridgeTick] = useState(0);

  const searchParams = useMemo(() => new URLSearchParams(search), [search]);
  const isWidget = pathname.startsWith("/widget");
  const transparent = isWidget && searchParams.get("transparent") === "1";

  const effectivePref = resolveThemePreference(settings.theme, searchParams.get("theme"));

  const theme = useMemo(
    () => resolveTheme(effectivePref),
    // systemTick triggers recalculation on OS theme change
    [effectivePref, systemTick],
  );

  useEffect(() => {
    applyThemeCssVars(theme, transparent);
    document.body.classList.toggle("tt-transparent", transparent);
  }, [theme, transparent]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const handler = () => setSystemTick((n) => n + 1);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setPathname(window.location.pathname);
      setSearch(window.location.search);
    };
    const onHostConfig = () => setHostBridgeTick((n) => n + 1);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("token-tally:widget-config", onHostConfig);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("token-tally:widget-config", onHostConfig);
    };
  }, []);

  const updateSettings = (next: WebSettings) => {
    if (!isWidget && next.theme !== settings.theme && searchParams.has("theme")) {
      const cleanedSearch = stripThemeQueryParam(search);
      window.history.replaceState({}, "", `${pathname}${cleanedSearch}${window.location.hash}`);
      setSearch(cleanedSearch);
    }
    setSettings(next);
    saveWebSettings(next);
  };

  const navigate = (to: string) => {
    window.history.pushState({}, "", to);
    setPathname(window.location.pathname);
    setSearch(window.location.search);
  };

  if (isWidget) {
    // Re-read in-memory host bridge globals when host dispatches `token-tally:widget-config`.
    void hostBridgeTick;
    const bridgeToken =
      typeof window.__TOKEN_TALLY_WIDGET_TOKEN__ === "string" &&
      window.__TOKEN_TALLY_WIDGET_TOKEN__.length > 0
        ? window.__TOKEN_TALLY_WIDGET_TOKEN__
        : undefined;
    const bridgeHubUrl =
      typeof window.__TOKEN_TALLY_WIDGET_HUB_URL__ === "string" &&
      window.__TOKEN_TALLY_WIDGET_HUB_URL__.length > 0
        ? window.__TOKEN_TALLY_WIDGET_HUB_URL__
        : undefined;

    return (
      <WidgetPage
        theme={theme}
        settings={settings}
        transparent={transparent}
        tokenOverride={bridgeToken ?? searchParams.get("token") ?? undefined}
        hubUrlOverride={bridgeHubUrl ?? searchParams.get("hubUrl") ?? undefined}
      />
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <HubShell
        theme={theme}
        settings={settings}
        onUpdateSettings={updateSettings}
        onOpenWidget={() => navigate("/widget")}
      >
        {(hub) => <UsagePage theme={theme} {...hub} />}
      </HubShell>
    </QueryClientProvider>
  );
}
