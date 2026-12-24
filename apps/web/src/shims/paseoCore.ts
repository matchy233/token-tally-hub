import type { z } from "zod";

/** Sync: @getpaseo/plugin dist/icons.js */
export const PLUGIN_SVG_ICON_MAX_BYTES = 64 * 1024;

export interface PluginThemeColors {
  readonly surface0: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly surface3: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly border: string;
  readonly borderSubtle: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly statusSuccess: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
  readonly statusInfo: string;
  readonly [key: string]: string;
}

export interface PluginTheme {
  readonly mode: "light" | "dark";
  readonly colors: PluginThemeColors;
}

export interface PluginRpcContract<
  TInput extends z.ZodTypeAny = any,
  TOutput extends z.ZodTypeAny = any,
> {
  readonly name: string;
  readonly input: TInput;
  readonly output: TOutput;
}

export type RpcOutput<T> = T extends { readonly output: infer O extends z.ZodTypeAny }
  ? z.infer<O>
  : any;

export type RpcInput<T> = T extends { readonly input: infer I extends z.ZodTypeAny }
  ? z.infer<I>
  : any;

export function defineSettings<T>(definition: T): T {
  return definition;
}

export function defineRpc<T>(definition: T): T {
  return definition;
}

export function settingsRpc<T = any>(_definition: T): {
  readonly read: PluginRpcContract<any, any>;
  readonly write: PluginRpcContract<any, any>;
  readonly reset: PluginRpcContract<any, any>;
} {
  return {
    read: { name: "settings.read", input: undefined as any, output: undefined as any },
    write: { name: "settings.write", input: undefined as any, output: undefined as any },
    reset: { name: "settings.reset", input: undefined as any, output: undefined as any },
  };
}
