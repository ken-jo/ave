/** Hooks, MCP runtimes and uninstall share the same package-scoped data directory and name rules. */
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";

import { agentPluginStorageName } from "../../plugins/agent-plugin-manifest.js";

const AGENT_PLUGIN_DATA_NAMESPACE = "agent-plugin-data";

export function agentPluginDataRoot(): string {
  return openFeatureNamespace(AGENT_PLUGIN_DATA_NAMESPACE, undefined, { role: "authority" }).dir;
}

export function agentPluginDataDir(
  name: string,
  override?: (name: string) => Promise<string>,
): Promise<string> {
  const storageName = agentPluginStorageName(name);
  return override?.(storageName) ?? openFeatureNamespace(AGENT_PLUGIN_DATA_NAMESPACE, undefined, { role: "authority" }).childDir(storageName);
}
