import type { UsageSource } from "@token-tally/protocol";
import type { PluginTheme } from "./shims/paseoCore.js";

export type ThemePreference = "system" | "dark" | "light";

export const THEME_OPTIONS = [
  { value: "system", label: "System", icon: "Monitor" },
  { value: "light", label: "Light", icon: "Sun" },
  { value: "dark", label: "Dark", icon: "Moon" },
] as const satisfies readonly {
  readonly value: ThemePreference;
  readonly label: string;
  readonly icon: "Monitor" | "Sun" | "Moon";
}[];

export function resolveThemePreference(
  saved: ThemePreference,
  queryOverride: string | null,
): ThemePreference {
  if (queryOverride === "dark" || queryOverride === "light") return queryOverride;
  return saved;
}

export function stripThemeQueryParam(search: string): string {
  const params = new URLSearchParams(search);
  if (!params.has("theme")) return search;
  params.delete("theme");
  const next = params.toString();
  return next ? `?${next}` : "";
}

// Sync: Matchy brand palette, shared with matchy.bio and styles.css.
export const DARK_THEME: PluginTheme = {
  mode: "dark",
  colors: {
    surface0: "#1d1929",
    surface1: "#231e31",
    surface2: "#2b253c",
    surface3: "#433765",
    foreground: "#fffaff",
    foregroundMuted: "#a8a1b8",
    border: "#302a42",
    borderSubtle: "#272236",
    accent: "#cba6f7",
    accentForeground: "#1d1929",
    statusSuccess: "#35c264",
    statusWarning: "#db932e",
    statusDanger: "#f7796d",
    statusInfo: "#5caaf6",
  },
};

export const LIGHT_THEME: PluginTheme = {
  mode: "light",
  colors: {
    surface0: "#f8f7f9",
    surface1: "#f2f0f5",
    surface2: "#ebe7f2",
    surface3: "#e5e0f0",
    foreground: "#241523",
    foregroundMuted: "#6c636e",
    border: "#e2dde9",
    borderSubtle: "#ece8f2",
    accent: "#8739ef",
    accentForeground: "#fffaff",
    statusSuccess: "#299f51",
    statusWarning: "#b37824",
    statusDanger: "#f12e2f",
    statusInfo: "#268ae0",
  },
};

const SOURCE_COLORS = {
  light: { paseo: "#257de0", "t3-code": "#00b894", cli: "#f2a600", desktop: "#ee7fac" },
  dark: { paseo: "#338ced", "t3-code": "#00a888", cli: "#d28e05", desktop: "#e24d8b" },
} as const;

export function sourceColors(theme: PluginTheme): Record<UsageSource, string> {
  return { ...SOURCE_COLORS[theme.mode], unidentified: theme.colors.foregroundMuted };
}

const BROWSER_CHROME = { dark: "#cba6f7", light: "#a67df2" } as const;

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
  root.style.setProperty("--tt-border-subtle", theme.colors.borderSubtle);
  root.style.setProperty("--tt-accent", theme.colors.accent);
  root.style.setProperty("--tt-accent-fg", theme.colors.accentForeground);
  root.style.setProperty("--tt-danger", theme.colors.statusDanger);
  root.style.colorScheme = theme.mode;
  root.dataset["theme"] = theme.mode;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = BROWSER_CHROME[theme.mode];
  }
}
