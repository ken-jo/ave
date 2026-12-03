import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPathError } from "../../lib/atomic-file.js";
import { assertNoConfinedProcessMayRun } from "../../lib/confined-process-phase.js";
import { TOMBSTONE_SUBDIR } from "../../plugins/installed-entry-fs.js";
import { agentPluginDataUnreachable, type MarketplaceContentSelection } from "./ledger.js";
import { proveRemoval, removeContent } from "./removal.js";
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

/** A tombstone may outlive the ledger or a reinstall. Recheck its package's authority at boot. */
export async function sweepAgentPluginData(ledgerPath: string, settings: () => MarketplaceContentSelection): Promise<void> {
  const parent = join(agentPluginDataRoot(), TOMBSTONE_SUBDIR);
  let entries: string[];
  try { entries = await readdir(parent); }
  catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const storageName = /^(.+)-[0-9]+-[0-9a-f]{8}$/u.exec(entry)?.[1];
    if (!storageName) continue;
    const path = join(parent, entry);
    const proof = await proveRemoval({ kind: "tree", path }, () => {
      assertNoConfinedProcessMayRun(path);
      return agentPluginDataUnreachable(ledgerPath, storageName, settings());
    });
    if (proof) await removeContent(proof);
  }
}
