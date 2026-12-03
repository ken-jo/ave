import type { MaterializedPluginContribution } from "../../plugins/plugin-contributions.js";

/** Host-owned identity and live admission shared by declarative projections. */
export interface LocalContentOrigin {
  id: string;
  label: string;
  refreshPolicy(): Promise<void>;
  isCurrent(workspace?: string): boolean;
}

export interface LocalExtensionText {
  origin: LocalContentOrigin;
  version: string;
  contributions: readonly MaterializedPluginContribution[];
}

export const LOCAL_AGENT_PLUGIN_OWNER_PREFIX = "local-agent-plugin/";

/** Refresh folder admission after preparation and run the final check and publication together. */
export async function publishWithLocalPolicy<T>(
  refreshPolicy: () => Promise<void>, signal: AbortSignal, publish: () => T,
): Promise<T> {
  signal.throwIfAborted();
  await refreshPolicy();
  signal.throwIfAborted();
  return publish();
}
