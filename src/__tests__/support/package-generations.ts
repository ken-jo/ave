import type { McpManager } from "../../mcp/mcp-manager.js";
import { PackageGenerationLeases } from "../../plugins/package-generation-leases.js";

/** Package leases that the given managers ask, as they ask the extension lifecycle in the app. */
export function wirePackageGenerations(...managers: ReadonlyArray<Pick<McpManager, "setPluginGenerationAccess">>) {
  const generations = Object.assign(new PackageGenerationLeases(), { listRoutineTemplates: () => [] });
  for (const manager of managers) manager.setPluginGenerationAccess(generations);
  return generations;
}
