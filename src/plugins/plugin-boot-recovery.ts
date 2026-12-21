import type { PluginPaths } from "./plugin-paths.js";
import { recoverPendingPluginUpdates } from "./marketplace-update-recovery.js";
import {
  reconcileRemovalTransactions,
  type ReconcileOptions,
  type RemovalTransactionReconciliationResult,
} from "./plugin-removal-transaction.js";
import { migratePluginRegistry, readPluginRegistry } from "./registry.js";

export interface PluginBootRecoveryResult {
  recovered: string[];
  unresolved: string[];
  removals: RemovalTransactionReconciliationResult;
  pendingRecoverySkipped: boolean;
}

/** Persist supported legacy rows before any recovery or runtime discovery. */
export async function preparePluginRegistryForBoot(
  paths: PluginPaths,
  options: { removalReconcile?: ReconcileOptions } = {},
): Promise<PluginBootRecoveryResult> {
  await migratePluginRegistry(paths.registryPath);
  const removals = await reconcileRemovalTransactions(paths, options.removalReconcile);
  if (removals.unresolved.length > 0) {
    return { recovered: [], unresolved: [], removals, pendingRecoverySkipped: true };
  }
  const pending = await recoverPendingPluginUpdates(paths);
  // Resolve the artifact journal first. A held row cannot vouch for either set of roots.
  const registry = await readPluginRegistry(paths.registryPath);
  const { pluginDependencyStore } = await import("./dependencies/host.js");
  const dependencies = pluginDependencyStore();
  for (const entry of registry.plugins) {
    if (!entry.manifestSha256 || entry.pendingUpdate || pending.unresolved.includes(entry.id)) continue;
    try {
      await dependencies.reconcileGeneration(entry.id, entry.manifestSha256);
    } catch {
      pending.unresolved.push(entry.id);
    }
  }
  if (!registry.pendingReview && !pending.unresolved.length && !registry.plugins.some((entry) => entry.pendingUpdate)) {
    pending.unresolved.push(...await dependencies.abandonOrphanedPending(new Set(registry.plugins.map((entry) => entry.id))));
  }
  return { ...pending, removals, pendingRecoverySkipped: false };
}
