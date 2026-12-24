import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AUTHOR_NAME, AUTHOR_URL, HubHeader, REPO_URL } from "./HubHeader.js";
import { DARK_THEME, LIGHT_THEME } from "./theme.js";

describe("HubHeader", () => {
  it("renders brand, Matchy author attribution, repo link, and selected theme radio", () => {
    const html = renderToStaticMarkup(
      <HubHeader
        page="usage"
        onOpenPage={() => {}}
        theme={LIGHT_THEME}
        compact={false}
        settings={{ hubUrl: "", readToken: "", theme: "light" }}
        onUpdateSettings={() => {}}
        onOpenWidget={() => {}}
      />,
    );

    expect(html).toContain("Token Tally");
    expect(html).toContain(`by ${AUTHOR_NAME}`);
    expect(html).toContain(`href="${AUTHOR_URL}"`);
    expect(html).toContain(`href="${REPO_URL}"`);
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Light theme"');
    expect(html).toContain('aria-checked="true" aria-label="Light theme"');
    expect(html).toContain('aria-checked="false" aria-label="Dark theme"');
    expect(html).toContain('href="/widget"');
    expect(html).toContain("Widget");
  });

  it("hides secondary button labels on compact viewports while keeping icon controls accessible", () => {
    const html = renderToStaticMarkup(
      <HubHeader
        page="usage"
        onOpenPage={() => {}}
        theme={DARK_THEME}
        compact={true}
        settings={{ hubUrl: "", readToken: "", theme: "dark" }}
        onUpdateSettings={() => {}}
        onOpenWidget={() => {}}
      />,
    );

    expect(html).toContain('data-compact="true"');
    expect(html).toContain(`by ${AUTHOR_NAME}`);
    expect(html).toContain('aria-checked="true" aria-label="Dark theme"');
    expect(html).toContain('aria-label="Open widget view"');
    expect(html).not.toContain('class="tt-theme-label"');
  });
});
