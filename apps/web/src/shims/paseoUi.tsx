import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ScrollView, TextInput as RNTextInput, type TextInputProps } from "react-native-web";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Bot,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Cpu,
  Crown,
  Download,
  ExternalLink,
  Filter,
  Folder,
  Gauge,
  Globe,
  Info,
  Key,
  Laptop,
  Layers,
  LineChart,
  Monitor,
  Moon,
  MoreHorizontal,
  PieChart,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Tag,
  Terminal,
  Ticket,
  TriangleAlert,
  TrendingDown,
  TrendingUp,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";

const LUCIDE_MAP: Record<string, LucideIcon> = {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Bot,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Cpu,
  Crown,
  Download,
  ExternalLink,
  Filter,
  Folder,
  Gauge,
  Globe,
  Info,
  Key,
  Laptop,
  Layers,
  LineChart,
  Monitor,
  Moon,
  MoreHorizontal,
  PieChart,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Tag,
  Terminal,
  Ticket,
  TriangleAlert,
  TrendingDown,
  TrendingUp,
  Wrench,
  X,
  Zap,
};

export interface IconProps {
  readonly name?: string;
  readonly icon?: { readonly svg: string } | string;
  readonly size?: number;
  readonly color?: string;
  readonly strokeWidth?: number;
}

export function Icon({ name, icon, size = 16, color = "currentColor", strokeWidth = 1.8 }: IconProps) {
  if (icon && typeof icon === "object" && "svg" in icon && typeof icon.svg === "string") {
    const svg = icon.svg
      .replace(/<svg\b([^>]*)>/i, (_match, attrs: string) => {
        const cleaned = attrs
          .replace(/\bwidth="[^"]*"/gi, "")
          .replace(/\bheight="[^"]*"/gi, "");
        return `<svg${cleaned} width="${size}" height="${size}">`;
      });
    return (
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: size,
          height: size,
          color,
          flexShrink: 0,
          lineHeight: 0,
        }}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }

  const iconName = typeof icon === "string" ? icon : name;
  const LucideComponent = iconName ? LUCIDE_MAP[iconName] : undefined;
  if (!LucideComponent) {
    return (
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          width: size,
          height: size,
          alignItems: "center",
          justifyContent: "center",
          color,
          fontSize: Math.max(10, size - 4),
          flexShrink: 0,
        }}
      >
        •
      </span>
    );
  }

  return (
    <LucideComponent
      size={size}
      color={color}
      strokeWidth={strokeWidth}
      style={{ flexShrink: 0 }}
    />
  );
}

export function TextInput(props: TextInputProps) {
  return <RNTextInput {...props} />;
}

interface ModalProps {
  readonly open: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly title?: string;
  readonly icon?: ReactNode;
  readonly children?: ReactNode;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableInside(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.tabIndex >= 0 && !el.hasAttribute("inert") && el.getClientRects().length > 0,
  );
}

function ModalBase({ open, onOpenChange, title, icon, children }: ModalProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const card = cardRef.current;
    if (card && !card.contains(document.activeElement)) {
      card.focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        e.preventDefault();
        onOpenChangeRef.current?.(false);
        return;
      }
      if (e.key !== "Tab" || !cardRef.current) return;
      const focusables = focusableInside(cardRef.current);
      if (focusables.length === 0) {
        e.preventDefault();
        cardRef.current.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || active === cardRef.current || !cardRef.current.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !cardRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const dialog = (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onOpenChange?.(false);
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        backgroundColor: "color-mix(in srgb, var(--tt-surface-0) var(--tt-dialog-backdrop), transparent)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom))",
        overscrollBehavior: "contain",
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{
          display: "flex",
          flexDirection: "column",
          width: "100%",
          maxWidth: 560,
          maxHeight: "85dvh",
          overflow: "hidden",
          outline: "none",
          borderRadius: 16,
          border: "1px solid color-mix(in srgb, var(--tt-fg) 10%, transparent)",
          backgroundColor: "var(--tt-surface-0)",
          color: "var(--tt-fg)",
          padding: 20,
          boxShadow: "var(--tt-dialog-shadow)",
        }}
      >
        {title ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              marginBottom: 12,
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 16, minWidth: 0 }}>
              {icon}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
            </div>
            <button
              type="button"
              onClick={() => onOpenChange?.(false)}
              aria-label="Close dialog"
              style={{
                background: "transparent",
                border: "none",
                color: "var(--tt-fg-muted)",
                cursor: "pointer",
                minWidth: 32,
                minHeight: 32,
                padding: 4,
                borderRadius: 8,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <X size={18} />
            </button>
          </div>
        ) : null}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overscrollBehavior: "contain",
          }}
        >
          {children}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}

function ModalContent({ children }: { readonly children?: ReactNode }) {
  return <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>{children}</div>;
}

export const Modal = Object.assign(ModalBase, { Content: ModalContent });

function formatToastText(args: readonly unknown[]): string {
  const parts: string[] = [];
  for (const arg of args) {
    if (typeof arg === "string" && arg.trim()) {
      parts.push(arg.trim());
    } else if (arg && typeof arg === "object") {
      const record = arg as Record<string, unknown>;
      for (const key of ["title", "message", "description"] as const) {
        if (typeof record[key] === "string" && record[key].trim()) {
          parts.push(record[key].trim());
        }
      }
    }
  }
  return parts.join(" — ");
}

function pushToast(level: "info" | "success" | "error", args: readonly unknown[]): void {
  const text = formatToastText(args);
  if (!text) return;
  if (typeof document === "undefined") {
    console.info(`[toast:${level}]`, text);
    return;
  }
  let stack = document.getElementById("tt-toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "tt-toast-stack";
    stack.className = "tt-toast-stack";
    stack.setAttribute("role", "status");
    stack.setAttribute("aria-live", "polite");
    document.body.appendChild(stack);
  }
  const item = document.createElement("div");
  item.className = level === "error" ? "tt-toast tt-toast-error" : "tt-toast";
  item.textContent = text;
  stack.appendChild(item);
  window.setTimeout(() => {
    item.remove();
    if (stack && stack.childElementCount === 0) stack.remove();
  }, 3500);
}

export function useToast() {
  return {
    show: (...args: unknown[]) => pushToast("info", args),
    info: (...args: unknown[]) => pushToast("info", args),
    success: (...args: unknown[]) => pushToast("success", args),
    error: (...args: unknown[]) => pushToast("error", args),
  };
}

export function SettingsSection({
  title,
  info,
  children,
}: {
  readonly title: string;
  readonly info?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontWeight: 600, fontSize: 14 }}>{title}</div>
      {info ? <div style={{ color: "var(--tt-fg-muted)", fontSize: 12 }}>{info}</div> : null}
      {children}
    </section>
  );
}

export function SettingsCard({ children }: { readonly children?: ReactNode }) {
  return (
    <div
      style={{
        border: "1px solid var(--tt-border)",
        borderRadius: 10,
        display: "flex",
        flexDirection: "column",
      }}
    >
      {children}
    </div>
  );
}

export function SettingsRow({
  label,
  hint,
  error,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px" }}>
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <div style={{ fontSize: 13 }}>{label}</div>
        {hint ? <div style={{ color: "var(--tt-fg-muted)", fontSize: 12 }}>{hint}</div> : null}
        {error ? <div style={{ color: "var(--tt-danger, #d8847b)", fontSize: 12 }}>{error}</div> : null}
      </div>
      {children}
    </div>
  );
}

export { ScrollView };
