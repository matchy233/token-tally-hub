import { useEffect, useMemo, useState } from "react";
import { DashboardPage } from "./DashboardPage.js";
import { loadWebSettings, saveWebSettings, type WebSettings } from "./settings.js";
import { applyThemeCssVars, resolveTheme, type ThemePreference } from "./theme.js";
import { WidgetPage } from "./WidgetPage.js";

export function App() {
  const [settings, setSettings] = useState<WebSettings>(() => loadWebSettings());
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);
  const [systemTick, setSystemTick] = useState(0);

  const searchParams = useMemo(() => new URLSearchParams(window.location.search), [pathname]);
  const isWidget = pathname.startsWith("/widget");
  const transparent = isWidget && searchParams.get("transparent") === "1";

  const themeOverride = searchParams.get("theme");
  const effectivePref: ThemePreference =
    themeOverride === "dark" || themeOverride === "light" ? themeOverride : settings.theme;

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
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const updateSettings = (next: WebSettings) => {
    setSettings(next);
    saveWebSettings(next);
  };

  const navigate = (to: string) => {
    window.history.pushState({}, "", to);
    setPathname(to);
  };

  if (isWidget) {
    return (
      <WidgetPage
        theme={theme}
        settings={settings}
        transparent={transparent}
        tokenOverride={searchParams.get("token") ?? undefined}
        hubUrlOverride={searchParams.get("hubUrl") ?? undefined}
      />
    );
  }

  return (
    <DashboardPage
      theme={theme}
      settings={settings}
      onUpdateSettings={updateSettings}
      onOpenWidget={() => navigate("/widget")}
    />
  );
}
