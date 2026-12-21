import { useState } from "react";
import type { z } from "zod";
import type { PluginTheme } from "./paseoCore.js";

export type PluginPaseoApi = Record<string, any>;

export interface PluginHostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: "online" | "offline";
}

export interface PluginScreenProps {
  readonly theme: PluginTheme;
  readonly layout: { readonly compact: boolean; readonly platform: string };
  readonly host: { readonly id: string; readonly label: string };
  readonly openScreen: (target: { readonly screenId: string }) => void;
  readonly params: Readonly<Record<string, unknown>>;
  readonly navigation?: {
    readonly openAgent?: (target: { readonly agentId: string; readonly serverId: string }) => void;
  };
}

export interface PluginSurfaceProps {
  readonly theme: PluginTheme;
}

export interface SettingsDefinition<S extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly id: string;
  readonly scope: string;
  readonly version: number;
  readonly schema: S;
}

export type SettingsState<T> = {
  readonly status: "ready";
  readonly values: T | undefined;
  readonly revision: string;
  readonly saving: boolean;
  readonly save: (next: T, revision: string) => Promise<boolean>;
};

function storageKey(id: string): string {
  return `token-tally-settings:${id}`;
}

function readStored<S extends z.ZodTypeAny>(definition: SettingsDefinition<S>): z.infer<S> | undefined {
  try {
    const raw = localStorage.getItem(storageKey(definition.id));
    if (raw === null) return undefined;
    const parsed = definition.schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Paseo keeps device settings for the plugin; the Hub keeps them in this browser. */
export function useSettings<S extends z.ZodTypeAny>(
  definition: SettingsDefinition<S>,
): SettingsState<z.infer<S>> {
  const [state, setState] = useState(() => ({ values: readStored(definition), revision: 0 }));
  return {
    status: "ready",
    values: state.values,
    revision: String(state.revision),
    saving: false,
    save: async (next, revision) => {
      if (revision !== String(state.revision)) return false;
      try {
        localStorage.setItem(storageKey(definition.id), JSON.stringify(next));
      } catch {
        // Private browsing can refuse storage; the screen keeps the change for this visit.
      }
      setState((current) => ({ values: next, revision: current.revision + 1 }));
      return true;
    },
  };
}
