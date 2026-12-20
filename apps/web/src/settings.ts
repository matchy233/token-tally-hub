import type { ThemePreference } from "./theme.js";

const STORAGE_KEY = "token-tally-web-settings-v1";

export interface WebSettings {
  readonly hubUrl: string;
  readonly readToken: string;
  readonly theme: ThemePreference;
}

export function loadWebSettings(): WebSettings {
  const fallback: WebSettings = {
    hubUrl: "",
    readToken: "",
    theme: "system",
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<WebSettings>;
    return {
      hubUrl: typeof parsed.hubUrl === "string" ? parsed.hubUrl.trim() : "",
      readToken: typeof parsed.readToken === "string" ? parsed.readToken.trim() : "",
      theme:
        parsed.theme === "dark" || parsed.theme === "light" || parsed.theme === "system"
          ? parsed.theme
          : "system",
    };
  } catch {
    return fallback;
  }
}

export function saveWebSettings(settings: WebSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore private browsing quota errors
  }
}

export function resolveEffectiveHubUrl(configured: string): string {
  if (configured.trim()) return configured.trim().replace(/\/+$/, "");
  if (typeof window !== "undefined") return window.location.origin;
  return "http://127.0.0.1:8787";
}
