import { useEffect, useState } from "react";
import type { WebSettings } from "./settings.js";
import type { PluginTheme } from "./shims/paseoCore.js";
import { Icon, Modal } from "./shims/paseoUi.js";
import { THEME_OPTIONS, type ThemePreference } from "./theme.js";

export const AUTHOR_NAME = "Matchy";
export const AUTHOR_URL = "https://matchy.bio";
export const REPO_URL = "https://github.com/matchy233/token-tally-hub";

function GitHubMark() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 1.27a11 11 0 0 0-3.48 21.46c.55.09.73-.24.73-.53v-1.85c-3.03.66-3.67-1.45-3.67-1.45-.5-1.26-1.21-1.6-1.21-1.6-.99-.68.07-.66.07-.66 1.09.08 1.67 1.12 1.67 1.12.97 1.66 2.54 1.18 3.16.9.1-.7.38-1.18.69-1.45-2.42-.27-4.96-1.21-4.96-5.38 0-1.19.42-2.16 1.12-2.92-.11-.28-.49-1.39.11-2.89 0 0 .92-.29 3 1.12a10.4 10.4 0 0 1 5.46 0c2.08-1.41 3-1.12 3-1.12.6 1.5.22 2.61.11 2.89.7.76 1.12 1.73 1.12 2.92 0 4.18-2.55 5.11-4.98 5.37.39.34.74 1.01.74 2.04v3.02c0 .29.18.63.74.53A11 11 0 0 0 12 1.27Z" />
    </svg>
  );
}

function ThemeSwitcher({
  theme,
  compact,
  preference,
  onChange,
}: {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly preference: ThemePreference;
  readonly onChange: (next: ThemePreference) => void;
}) {
  return (
    <div className="tt-theme-group" role="radiogroup" aria-label="Color theme">
      {THEME_OPTIONS.map((option) => {
        const selected = preference === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={`${option.label} theme`}
            title={`${option.label} theme`}
            className="tt-theme-btn"
            onClick={() => {
              if (!selected) onChange(option.value);
            }}
          >
            <Icon
              name={option.icon}
              size={13}
              color={selected ? theme.colors.foreground : theme.colors.foregroundMuted}
            />
            {!compact ? <span className="tt-theme-label">{option.label}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function HubSettingsModal({
  open,
  onOpenChange,
  theme,
  settings,
  onSave,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly theme: PluginTheme;
  readonly settings: WebSettings;
  readonly onSave: (next: WebSettings) => void;
}) {
  const [draftHubUrl, setDraftHubUrl] = useState(settings.hubUrl);
  const [draftToken, setDraftToken] = useState(settings.readToken);

  useEffect(() => {
    if (!open) return;
    setDraftHubUrl(settings.hubUrl);
    setDraftToken(settings.readToken);
  }, [open, settings.hubUrl, settings.readToken]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Hub Settings"
      icon={<Icon name="Settings" size={16} color={theme.colors.foregroundMuted} />}
    >
      <form
        className="tt-settings-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSave({
            ...settings,
            hubUrl: draftHubUrl.trim(),
            readToken: draftToken.trim(),
          });
          onOpenChange(false);
        }}
      >
        <label className="tt-field">
          <span className="tt-field-label">Hub URL</span>
          <input
            className="tt-input"
            placeholder={typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787"}
            value={draftHubUrl}
            onChange={(event) => setDraftHubUrl(event.target.value)}
          />
        </label>
        <label className="tt-field">
          <span className="tt-field-label">Read token (HUB_READ_TOKEN)</span>
          <input
            className="tt-input"
            type="password"
            placeholder="Leave empty when Hub auth is off"
            value={draftToken}
            onChange={(event) => setDraftToken(event.target.value)}
          />
        </label>
        <div className="tt-settings-footer">
          <button type="button" className="tt-btn" onClick={() => onOpenChange(false)}>
            Cancel
          </button>
          <button type="submit" className="tt-btn tt-btn-primary">
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

function isPlainLeftClick(event: React.MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export type HubPage = "usage" | "overview";

export const PAGE_PATHS: Record<HubPage, string> = { usage: "/", overview: "/overview" };

const PAGES = [
  { page: "usage", label: "Usage", icon: "LineChart" },
  { page: "overview", label: "Overview", icon: "PieChart" },
] as const satisfies readonly { readonly page: HubPage; readonly label: string; readonly icon: string }[];

function PageNav({
  theme,
  compact,
  current,
  onOpen,
}: {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly current: HubPage;
  readonly onOpen: (page: HubPage) => void;
}) {
  return (
    <nav className="tt-theme-group" aria-label="Pages">
      {PAGES.map(({ page, label, icon }) => {
        const selected = page === current;
        return (
          <a
            key={page}
            href={PAGE_PATHS[page]}
            className="tt-theme-btn"
            aria-current={selected ? "page" : undefined}
            aria-label={compact ? label : undefined}
            title={label}
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              if (!selected) onOpen(page);
            }}
          >
            <Icon
              name={icon}
              size={13}
              color={selected ? theme.colors.foreground : theme.colors.foregroundMuted}
            />
            {!compact ? <span className="tt-theme-label">{label}</span> : null}
          </a>
        );
      })}
    </nav>
  );
}

export interface HubHeaderProps {
  readonly page: HubPage;
  readonly onOpenPage: (page: HubPage) => void;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly settings: WebSettings;
  readonly onUpdateSettings: (next: WebSettings) => void;
  readonly onOpenWidget: () => void;
}

export function HubHeader({
  page,
  onOpenPage,
  theme,
  compact,
  settings,
  onUpdateSettings,
  onOpenWidget,
}: HubHeaderProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <>
      <header className="tt-hub-header" data-compact={compact ? "true" : "false"}>
        <div className="tt-header-left">
          <div className="tt-header-brand">
            <img
              src="/icons/icon.svg"
              alt=""
              width={22}
              height={22}
              className="tt-header-logo"
            />
            <span className="tt-header-title">Token Tally</span>
          </div>
          <span className="tt-header-sep" aria-hidden="true">
            ·
          </span>
          <a
            href={AUTHOR_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tt-header-author"
            title={`Made by ${AUTHOR_NAME}`}
          >
            by {AUTHOR_NAME}
          </a>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tt-header-icon-link"
            aria-label="Token Tally Hub on GitHub"
            title="matchy233/token-tally-hub"
          >
            <GitHubMark />
          </a>
        </div>

        <div className="tt-header-actions">
          <PageNav theme={theme} compact={compact} current={page} onOpen={onOpenPage} />

          <ThemeSwitcher
            theme={theme}
            compact={compact}
            preference={settings.theme}
            onChange={(nextTheme) => onUpdateSettings({ ...settings, theme: nextTheme })}
          />

          <a
            href="/widget"
            className="tt-btn tt-header-btn"
            title="Open embeddable widget view (/widget)"
            aria-label={compact ? "Open widget view" : undefined}
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              onOpenWidget();
            }}
          >
            <Icon name="LayoutGrid" size={14} color={theme.colors.foregroundMuted} />
            {!compact ? <span>Widget</span> : null}
          </a>

          <button
            type="button"
            className="tt-btn tt-header-btn"
            onClick={() => setSettingsOpen(true)}
            aria-label="Hub connection settings"
            title="Hub connection settings"
          >
            <Icon name="Settings" size={14} color={theme.colors.foregroundMuted} />
          </button>
        </div>
      </header>

      <HubSettingsModal
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        theme={theme}
        settings={settings}
        onSave={onUpdateSettings}
      />
    </>
  );
}
