import { describe, expect, it } from "bun:test";
import {
  DARK_THEME,
  LIGHT_THEME,
  resolveTheme,
  resolveThemePreference,
  stripThemeQueryParam,
} from "./theme.js";

function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) throw new Error(`Invalid hex color: ${hex}`);
  const channels = [match[1]!, match[2]!, match[3]!].map((part) => {
    const srgb = parseInt(part, 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Web theme palette alignment and contrast", () => {
  it("preserves Matchy brand dark canvas/accent with calm borders and WCAG AA+ text contrast", () => {
    const c = DARK_THEME.colors;
    expect(c.surface0).toBe("#1d1929");
    expect(c.accent).toBe("#cba6f7");

    // Surfaces step monotonically upward from canvas
    expect(relativeLuminance(c.surface0)).toBeLessThan(relativeLuminance(c.surface1));
    expect(relativeLuminance(c.surface1)).toBeLessThan(relativeLuminance(c.surface2));
    expect(relativeLuminance(c.surface2)).toBeLessThan(relativeLuminance(c.surface3));

    // Borders stay calm (never brighter than surface3; borderSubtle softer than border)
    expect(relativeLuminance(c.border)).toBeLessThan(relativeLuminance(c.surface3));
    expect(relativeLuminance(c.borderSubtle)).toBeLessThan(relativeLuminance(c.border));

    // WCAG contrast checks
    expect(contrastRatio(c.foreground, c.surface0)).toBeGreaterThanOrEqual(12);
    expect(contrastRatio(c.foregroundMuted, c.surface0)).toBeGreaterThanOrEqual(6.5);
    expect(contrastRatio(c.foregroundMuted, c.surface1)).toBeGreaterThanOrEqual(5.5);
    expect(contrastRatio(c.accent, c.surface0)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(c.accentForeground, c.accent)).toBeGreaterThanOrEqual(7);
  });

  it("preserves Matchy brand light canvas/accent with subtle borders and WCAG AA+ text contrast", () => {
    const c = LIGHT_THEME.colors;
    expect(c.surface0).toBe("#f8f7f9");
    expect(c.accent).toBe("#8739ef");

    // Surfaces step monotonically downward from canvas
    expect(relativeLuminance(c.surface0)).toBeGreaterThan(relativeLuminance(c.surface1));
    expect(relativeLuminance(c.surface1)).toBeGreaterThan(relativeLuminance(c.surface2));
    expect(relativeLuminance(c.surface2)).toBeGreaterThan(relativeLuminance(c.surface3));

    // Borders stay light and subtle (higher luminance than harsh #d6d1de)
    expect(relativeLuminance(c.border)).toBeGreaterThan(0.72);
    expect(relativeLuminance(c.borderSubtle)).toBeGreaterThan(relativeLuminance(c.border));

    // WCAG contrast checks
    expect(contrastRatio(c.foreground, c.surface0)).toBeGreaterThanOrEqual(12);
    expect(contrastRatio(c.foregroundMuted, c.surface0)).toBeGreaterThanOrEqual(5);
    expect(contrastRatio(c.foregroundMuted, c.surface1)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(c.accent, c.surface0)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(c.accentForeground, c.accent)).toBeGreaterThanOrEqual(4.5);
  });

  it("resolves explicit dark/light preferences and defaults system to dark without window", () => {
    expect(resolveTheme("dark")).toBe(DARK_THEME);
    expect(resolveTheme("light")).toBe(LIGHT_THEME);
    expect(resolveTheme("system")).toBe(DARK_THEME);
  });

  it("applies valid query overrides and strips theme query param when switching manually", () => {
    expect(resolveThemePreference("system", "light")).toBe("light");
    expect(resolveThemePreference("light", "dark")).toBe("dark");
    expect(resolveThemePreference("light", "invalid")).toBe("light");
    expect(resolveThemePreference("dark", null)).toBe("dark");

    expect(stripThemeQueryParam("?theme=dark")).toBe("");
    expect(stripThemeQueryParam("?theme=light&transparent=1")).toBe("?transparent=1");
    expect(stripThemeQueryParam("?foo=bar")).toBe("?foo=bar");
  });
});
