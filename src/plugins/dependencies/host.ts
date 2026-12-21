/** Host install work for plugin runtime dependencies (owner decision 2026-12-21): the declared pinned artifacts are fetched through
 * the marketplace network gate, verified and sealed, with no plugin code running. Loaded lazily by install, first start and
 * uninstall so the boot bundle never carries the extractor, decoder or header parsers. */
import { openMarketplaceNetworkGate } from "../../marketplace/net/host-network-gate.js";
import { downloadChunks } from "../../marketplace/resolve/download.js";
import { join } from "node:path";
import { createLogger } from "../../lib/logger.js";
import { AVE_HOME_RUNTIME_DIRECTORY, assertAveHomeRuntimeBoundary, aveHome } from "../../shared/ave-home.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../marketplace-artifact-limits.js";
import type { PluginManifestFields } from "../public-contract.js";
import {
  currentDependencyPlatform,
  declaredRuntimeDependencies,
  dependencyOriginChanges,
  dependencyReviewDigest,
  type DependencyOriginChange,
  type SelectedDependencyArtifact,
  selectDependencyArtifact,
} from "./declaration.js";
import { PluginDependencyError } from "./errors.js";
import { type DependencyArchiveFetch, type DependencySealRecord, PluginDependencyStore } from "./store.js";

const log = createLogger("plugin-dependencies");

let store: PluginDependencyStore | undefined;

/** Test seam: a store over a temporary runtime folder; `undefined` restores the AVE_HOME store. */
export function setPluginDependencyStoreForTest(next: PluginDependencyStore | undefined): void {
  store = next;
}

export function pluginDependencyStore(): PluginDependencyStore {
  store ??= new PluginDependencyStore({
    runtimeRoot: join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY),
    limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS,
    allowSymlinks: process.platform !== "win32",
    assertRuntimeBoundary: () => assertAveHomeRuntimeBoundary(),
    onRetireFailure: (path, error) => log.warn({ err: error, path }, "unreferenced plugin dependency root kept until the next retirement"),
  });
  return store;
}

/** Download one pinned artifact through the marketplace gate: §7.4 rules, pinned addresses, an exact announced length. */
async function* fetchThroughMarketplaceGate(selected: SelectedDependencyArtifact, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const { gate } = await openMarketplaceNetworkGate();
  yield* downloadChunks(selected.artifact.url, {
    gate,
    catalog: null,
    official: false,
    maxBytes: selected.artifact.size,
    exactBytes: selected.artifact.size,
    ...(signal ? { signal } : {}),
  });
}

interface PluginDependencyPlan {
  /** Artifacts for this platform, with their seal keys. Unsupported optional dependencies are absent. */
  selected: SelectedDependencyArtifact[];
  /** The committed generation's declared download host per dependency; empty when nothing was committed. */
  committedOrigins: Record<string, string>;
}

/** What this manifest needs on this machine, compared with the committed generation's download hosts. */
async function planPluginDependencies(manifest: PluginManifestFields & { id: string }): Promise<PluginDependencyPlan> {
  const declarations = declaredRuntimeDependencies(manifest);
  if (declarations.length === 0) return { selected: [], committedOrigins: {} };
  const platform = currentDependencyPlatform();
  if (platform === null) {
    const required = declarations.find((declaration) => declaration.optional !== true);
    if (required) throw new PluginDependencyError("dependency-platform-unsupported", `dependency "${required.id}" has no artifact for ${process.platform}-${process.arch}`);
    return { selected: [], committedOrigins: {} };
  }
  const selected: SelectedDependencyArtifact[] = [];
  for (const declaration of declarations) {
    const choice = selectDependencyArtifact(declaration, platform);
    if (choice.kind === "artifact") selected.push(choice.selected);
  }
  const receipt = await pluginDependencyStore().readReceipt(manifest.id);
  return { selected, committedOrigins: Object.fromEntries(receipt.committed.map((row) => [row.dependencyId, row.origin])) };
}

export class PluginDependencyOriginReviewError extends PluginDependencyError {
  constructor(readonly pluginId: string, readonly changes: readonly DependencyOriginChange[]) {
    super("dependency-origin-review", `plugin "${pluginId}" changes the download host of ${changes.map((change) => `"${change.dependencyId}" (${change.before ?? "new"} -> ${change.after})`).join(", ")}; the user must review it first`);
    this.name = "PluginDependencyOriginReviewError";
  }
}

export interface SealPluginDependenciesOptions {
  /**
   * Whose decision covers the download hosts of artifacts that still need a fetch:
   * - "user": the user reviewed this exact plan (an interactive install or update);
   * - "committed": an unattended update; every host must already be a committed host, so a dependency added by an update
   *   from a version without dependencies also waits;
   * - "committed-or-installed": first start; with nothing committed, the installed manifest (reviewed at install) is the baseline.
   */
  originAuthority: "user" | "committed" | "committed-or-installed";
  reviewedDependencies?: string;
  reportProgress?: (done: number, total: number) => void;
  fetchArchive?: DependencyArchiveFetch;
  signal?: AbortSignal;
  /** Called once an announcement is written, so a failed install can abandon it. */
  onAnnounced?: () => void;
}

/** Announce, then seal every artifact this manifest needs here. The caller commits the records once the generation is active,
 * or abandons them if it is not. A declared host change without review seals nothing. */
export async function sealPluginDependencies(
  manifest: PluginManifestFields & { id: string },
  options: SealPluginDependenciesOptions,
): Promise<{ records: DependencySealRecord[]; sealedNow: number }> {
  const plan = await planPluginDependencies(manifest);
  const changes = dependencyOriginChanges(plan.committedOrigins, Object.fromEntries(plan.selected.map((item) => [item.declaration.id, item.origin])));
  if (options.reviewedDependencies !== undefined && options.reviewedDependencies !== dependencyReviewDigest(plan.committedOrigins, declaredRuntimeDependencies(manifest))) {
    throw new PluginDependencyOriginReviewError(manifest.id, changes);
  }
  if (options.originAuthority === "committed" && changes.length) throw new PluginDependencyOriginReviewError(manifest.id, changes);
  if (plan.selected.length === 0) return { records: [], sealedNow: 0 };
  const deps = pluginDependencyStore();
  const records: DependencySealRecord[] = [];
  const missing: SelectedDependencyArtifact[] = [];
  for (const item of plan.selected) {
    const sealed = await deps.sealedRecord(manifest.id, item.declaration.id, item.sealKey);
    if (sealed !== undefined && await deps.hasRoot(manifest.id, item.declaration.id, item.sealKey)) records.push(sealed);
    else missing.push(item);
  }
  if (missing.length === 0) return { records, sealedNow: 0 };
  // Activation can resolve already sealed candidate roots while the install still owns rollback.
  if (options.originAuthority === "committed-or-installed" && Object.keys(plan.committedOrigins).length > 0 && changes.length) {
    throw new PluginDependencyOriginReviewError(manifest.id, changes);
  }
  await deps.announce(manifest.id, missing.map((item) => ({ dependencyId: item.declaration.id, sealKey: item.sealKey })));
  options.onAnnounced?.();
  let done = 0;
  for (const item of missing) {
    options.reportProgress?.(done, missing.length);
    const record = await deps.seal(manifest.id, item, options.fetchArchive ?? ((selected) => fetchThroughMarketplaceGate(selected, options.signal)));
    await deps.recordSealed(manifest.id, record);
    records.push(record);
    done += 1;
  }
  options.reportProgress?.(done, missing.length);
  log.info("plugin dependencies sealed: %s (%d)", manifest.id, missing.length);
  return { records, sealedNow: missing.length };
}

/** First start: install or repair what is missing without a window, unless a declared host changed since the committed generation. */
export async function ensurePluginDependenciesForStart(
  manifest: PluginManifestFields & { id: string },
  reportProgress?: (done: number, total: number) => void,
): Promise<void> {
  await pluginDependencyStore().retryDeferredCommit(manifest.id);
  const { records, sealedNow } = await sealPluginDependencies(manifest, { originAuthority: "committed-or-installed", ...(reportProgress ? { reportProgress } : {}) });
  // A repair or a first start seals and commits. When everything was already sealed (an install in progress activates its new
  // generation before its own commit), the installer owns the commit or the abandon, so a rollback keeps the old roots live.
  if (sealedNow > 0) await pluginDependencyStore().commit(manifest.id, records);
}

/** Uninstall: dependency roots and the dependency receipt go; the plugin's data/ is elsewhere and stays. */
export async function removePluginDependencies(pluginId: string): Promise<void> {
  await pluginDependencyStore().removePlugin(pluginId);
}
