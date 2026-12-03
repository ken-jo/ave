import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPathError } from "../../lib/atomic-file.js";
import { assertNoConfinedProcessMayRun } from "../../lib/confined-process-phase.js";
import { TOMBSTONE_SUBDIR } from "../../plugins/installed-entry-layout.js";
import { agentPluginDataUnreachable, type MarketplaceContentSelection } from "./ledger.js";
import { proveRemoval, removeContent } from "./removal.js";
import { agentPluginDataRoot } from "./agent-plugin-data.js";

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
