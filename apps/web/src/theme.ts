import type { PluginTheme } from "./shims/paseoCore.js";

export type ThemePreference = "system" | "dark" | "light";

export const DARK_THEME: PluginTheme = {
  mode: "dark",
  colors: {
    surface0: "#09090b",
    surface1: "#111114",
    surface2: "#1c1c21",
    surface3: "#27272a",
    foreground: "#fafafa",
    foregroundMuted: "#a1a1aa",
    border: "#27272a",
    borderSubtle: "#1f1f23",
    accent: "#2596ff",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
};

export const LIGHT_THEME: PluginTheme = {
  mode: "light",
  colors: {
    surface0: "#ffffff",
    surface1: "#f9fafb",
    surface2: "#f1f3f5",
    surface3: "#e4e4e7",
    foreground: "#09090b",
    foregroundMuted: "#71717a",
    border: "#e4e4e7",
    borderSubtle: "#f1f1f4",
    accent: "#2596ff",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
    statusInfo: "#0284c7",
  },
};

export function resolveTheme(pref: ThemePreference): PluginTheme {
  if (pref === "dark") return DARK_THEME;
  if (pref === "light") return LIGHT_THEME;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return LIGHT_THEME;
  }
  return DARK_THEME;
}

export function applyThemeCssVars(theme: PluginTheme, transparent = false): void {
  const root = document.documentElement;
  root.style.setProperty("--tt-surface-0", transparent ? "transparent" : theme.colors.surface0);
  root.style.setProperty("--tt-surface-1", theme.colors.surface1);
  root.style.setProperty("--tt-surface-2", theme.colors.surface2);
  root.style.setProperty("--tt-fg", theme.colors.foreground);
  root.style.setProperty("--tt-fg-muted", theme.colors.foregroundMuted);
  root.style.setProperty("--tt-border", theme.colors.border);
  root.style.setProperty("--tt-accent", theme.colors.accent);
  root.dataset["theme"] = theme.mode;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = theme.colors.surface0;
  }
}
