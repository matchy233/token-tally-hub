import { UsageBackendContext, UsageScreen } from "paseo-token-tally/ui";
import { useMemo } from "react";
import type { HubConnection } from "./HubShell.js";
import { hubUsageBackend } from "./hubBackend.js";
import type { PluginTheme } from "./shims/paseoCore.js";

const HOST = { id: "hub", label: "Hub" } as const;
const NO_PARAMS = {};

/** The plugin's Usage screen, fed from the Hub. */
export function UsagePage({
  theme,
  client,
  machines,
  compact,
}: HubConnection & { readonly theme: PluginTheme }) {
  const backend = useMemo(() => hubUsageBackend(client, machines), [client, machines]);
  const layout = useMemo(() => ({ compact, platform: "web" }), [compact]);
  return (
    <UsageBackendContext.Provider value={backend}>
      <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
        <UsageScreen theme={theme} layout={layout} host={HOST} openScreen={() => {}} params={NO_PARAMS} />
      </div>
    </UsageBackendContext.Provider>
  );
}
