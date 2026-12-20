import { useState } from "react";
import type { z } from "zod";
import type { PluginRpcContract, RpcInput, RpcOutput } from "./paseoCore.js";

export type PluginPaseoApi = Record<string, any>;

export interface SettingsDefinition<S extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly id: string;
  readonly scope: string;
  readonly version: number;
  readonly schema: S;
}

export type SettingsState<T> = {
  readonly status: "ready" | "invalid";
  readonly values: T;
  readonly revision: number;
  readonly save: (next: T, revision: number) => Promise<void>;
};

export function useSettings<S extends z.ZodTypeAny>(
  definition?: SettingsDefinition<S>,
): SettingsState<z.infer<S>> {
  const [state, setState] = useState<{ values: z.infer<S>; revision: number }>(() => {
    const parsed = definition?.schema.safeParse({});
    return {
      values: (parsed?.success ? parsed.data : {}) as z.infer<S>,
      revision: 0,
    };
  });

  return {
    status: "ready",
    values: state.values,
    revision: state.revision,
    save: async (next: z.infer<S>, revision: number) => {
      setState({ values: next, revision: revision + 1 });
    },
  };
}

export function useRpc<TRpc extends PluginRpcContract<any, any> = PluginRpcContract<any, any>>(
  _rpc?: TRpc,
  _options?: unknown,
): (input?: RpcInput<TRpc>) => Promise<RpcOutput<TRpc>> {
  return async () => {
    throw new Error("Paseo RPC is not available in standalone Hub web mode.");
  };
}

export function getPluginRpc(): undefined {
  return undefined;
}
