import type { PluginTheme } from "./shims/paseoCore.js";

export type ThemePreference = "system" | "dark" | "light";

// Sync: Matchy brand palette, shared with matchy.bio and styles.css.
export const DARK_THEME: PluginTheme = {
  mode: "dark",
  colors: {
    surface0: "#1d1929",
    surface1: "#272139",
    surface2: "#383443",
    surface3: "#433765",
    foreground: "#fffaff",
    foregroundMuted: "#beb8c9",
    border: "#4d4366",
    borderSubtle: "#383443",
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
    surface1: "#f0eff2",
    surface2: "#edeaf4",
    surface3: "#e5e0f0",
    foreground: "#241523",
    foregroundMuted: "#574c58",
    border: "#d6d1de",
    borderSubtle: "#e5e0f0",
    accent: "#8739ef",
    accentForeground: "#fffaff",
    statusSuccess: "#299f51",
    statusWarning: "#b37824",
    statusDanger: "#f12e2f",
    statusInfo: "#268ae0",
  },
};

export const CANVAS_DEEP = { dark: "#151120", light: "#edeaf4" } as const;

const BROWSER_CHROME ={ dark: "#cba6f7", light: "#a67df2" } as const;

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
  root.style.setProperty("--tt-accent-fg", theme.colors.accentForeground);
  root.style.colorScheme = theme.mode;
  root.dataset["theme"] = theme.mode;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    meta.content = BROWSER_CHROME[theme.mode];
  }
}
