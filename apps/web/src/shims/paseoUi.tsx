import type { ReactNode } from "react";
import { useEffect } from "react";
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
  LayoutGrid,
  LineChart,
  Monitor,
  Moon,
  MoreHorizontal,
  PieChart,
  Plug,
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
  LayoutGrid,
  LineChart,
  Monitor,
  Moon,
  MoreHorizontal,
  PieChart,
  Plug,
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

function ModalBase({ open, onOpenChange, title, icon, children }: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange?.(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={() => onOpenChange?.(false)}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        backgroundColor: "rgba(0, 0, 0, 0.55)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: 560,
          maxHeight: "85vh",
          overflowY: "auto",
          borderRadius: 12,
          border: "1px solid var(--tt-border)",
          backgroundColor: "var(--tt-surface-1)",
          color: "var(--tt-fg)",
          padding: 20,
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.35)",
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
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 16 }}>
              {icon}
              <span>{title}</span>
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
                padding: 4,
                borderRadius: 6,
                display: "inline-flex",
              }}
            >
              <X size={16} />
            </button>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}

function ModalContent({ children }: { readonly children?: ReactNode }) {
  return <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>{children}</div>;
}

export const Modal = Object.assign(ModalBase, { Content: ModalContent });

export function useToast() {
  const emit = (level: string, ...args: unknown[]) => {
    console.info(`[toast:${level}]`, ...args);
  };
  return {
    show: (...args: unknown[]) => emit("info", ...args),
    info: (...args: unknown[]) => emit("info", ...args),
    success: (...args: unknown[]) => emit("success", ...args),
    error: (...args: unknown[]) => emit("error", ...args),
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
