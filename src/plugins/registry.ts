import { resolvePackageLifecycle } from "../marketplace/content/package-lifecycle.js";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, resolve } from "node:path";
import type { PluginAccessSpec, PluginRegistry, PluginRegistryEntry, PluginRegistryEntryInstallSource } from "./types.js";
import { logPluginLifecycle, PluginPhase } from "./lifecycle-log.js";
import { AVE_HOME_INPUT_MAX_BYTES, assertAveHomeInputWritable, readAveHomeInput } from "../shared/ave-home-trust.js";
import { isCommittedAtomicWriteError } from "../lib/atomic-file.js";
import { withAveHomeAuthorityLock, writeAveHomeAuthorityFileAsync } from "../shared/ave-home-authority.js";
import { withInstalledStateMutation } from "../main/installed-state-mutation.js";
import { FileLockReleaseError, withInProcessFileQueue } from "../lib/with-file-lock.js";
import { assertSafeArtifactSlug } from "./plugin-id.js";
import { resolveTrustedRegistryManifestPath } from "./registry-manifest-trust.js";
import { isRecord, isStringArray } from "../shared/is-record.js";
import type { PluginRegistryState } from "../contract/app-contract.js";
import { isTransientFsLockError } from "../lib/transient-fs-lock-retry.js";
import { sleep } from "../shared/abortable-deadline.js";

export function resolveExtensionInstall(registry: PluginRegistry, name: string) {
  const selected = registry.plugins.find((entry) => entry.id === name);
  return resolvePackageLifecycle({
    target: { kind: "plugin" as const, name, canRepair: false },
    retained: selected ? [selected] : [],
    unavailable: registry.pendingReview === true,
    held: !!(selected?.pendingUpdate || selected?.pendingCleanup?.length),
    selected,
    standalone: false,
  });
}

/** Normalize legacy install-source fields and remove retired grants without weakening receipt checks. */
interface LegacyRegistryEntry extends Omit<PluginRegistryEntry, "installSource"> {
  installedBy?: "admin" | "user";
  _devLinked?: boolean;
  /** Read legacy dev-link strings only to normalize them to local-dev. */
  installSource?: PluginRegistryEntryInstallSource | "dev-link";
}

/** Remove retired tool, event and approval grants; persisted JSON is untrusted. */
export function stripLegacyPluginToolGrants(
  access: PluginAccessSpec | undefined,
): { access: PluginAccessSpec | undefined; changed: boolean; toolGrantsRemoved: boolean; eventOrApprovalGrantsRemoved: boolean } {
  if (!access || !Array.isArray(access.plugins)) {
    return { access, changed: false, toolGrantsRemoved: false, eventOrApprovalGrantsRemoved: false };
  }
  const accessRecord = access as unknown as Record<string, unknown>;
  const approvalScopesRemoved = Object.prototype.hasOwnProperty.call(accessRecord, "agentApprovalScopes");
  let changed = approvalScopesRemoved;
  let toolGrantsRemoved = false;
  let eventOrApprovalGrantsRemoved = approvalScopesRemoved;
  const plugins = access.plugins.flatMap((target) => {
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      changed = true;
      return [];
    }
    const record = target as unknown as Record<string, unknown>;
    const hasTools = Object.prototype.hasOwnProperty.call(record, "tools");
    const hasEvents = Object.prototype.hasOwnProperty.call(record, "events");
    if (!hasTools && !hasEvents) return [target];
    changed = true;
    toolGrantsRemoved ||= hasTools;
    eventOrApprovalGrantsRemoved ||= hasEvents;
    const retainedTarget = Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== "tools" && key !== "events"),
    );
    return [retainedTarget as unknown as typeof target];
  });
  const retainedAccess = Object.fromEntries(
    Object.entries(accessRecord).filter(([key]) => key !== "agentApprovalScopes"),
  );
  return {
    access: changed ? { ...retainedAccess, plugins } as unknown as PluginAccessSpec : access,
    changed,
    toolGrantsRemoved,
    eventOrApprovalGrantsRemoved,
  };
}

/** Return null when conformant; report legacy install-source rewrites once rather than silently changing trust. */
function migrateLegacyEntry(
  entry: LegacyRegistryEntry,
  out: { devLinkRewritten: boolean; legacyToolGrantsRemoved: boolean; legacyEventOrApprovalGrantsRemoved: boolean },
): PluginRegistryEntry | null {
  const hasLegacy = entry.installedBy !== undefined || entry._devLinked !== undefined;
  const hasDevLinkInstallSource = entry.installSource === "dev-link";
  const cleanedAccess = stripLegacyPluginToolGrants(entry.approvedPluginAccess);
  // Conformant entries need no migration, including entries with no derivable installSource.
  if (!hasLegacy && !hasDevLinkInstallSource && !cleanedAccess.changed) return null;
  if (cleanedAccess.toolGrantsRemoved) out.legacyToolGrantsRemoved = true;
  if (cleanedAccess.eventOrApprovalGrantsRemoved) out.legacyEventOrApprovalGrantsRemoved = true;
  let installSource: PluginRegistryEntryInstallSource | undefined;
  if (hasDevLinkInstallSource || entry._devLinked === true) {
    installSource = "local-dev";
    out.devLinkRewritten = true;
  } else if (entry.installSource !== undefined) {
    installSource = entry.installSource as PluginRegistryEntryInstallSource;
  } else if (entry.installedBy === "admin") {
    installSource = "admin";
  } else if (entry.installedBy === "user") {
    installSource = "user";
  }
  const migrated: PluginRegistryEntry = {
    id: entry.id,
    manifestPath: entry.manifestPath,
  };
  if (entry.manifestSha256 !== undefined) migrated.manifestSha256 = entry.manifestSha256;
  if (entry.enabled !== undefined) migrated.enabled = entry.enabled;
  if (entry.bundleRefs !== undefined) migrated.bundleRefs = entry.bundleRefs;
  if (cleanedAccess.access !== undefined) migrated.approvedPluginAccess = cleanedAccess.access;
  if (installSource !== undefined) migrated.installSource = installSource;
  if (entry.origin !== undefined) migrated.origin = entry.origin;
  if (entry.installedAt !== undefined) migrated.installedAt = entry.installedAt;
  if (entry.pendingUpdate !== undefined) migrated.pendingUpdate = entry.pendingUpdate;
  if (entry.pendingCleanup !== undefined) {
    migrated.pendingCleanup = entry.pendingCleanup.map((item) => ({ ...item }));
  }
  return migrated;
}

/** Prune from installed entries only when the registry can vouch for them; malformed or replaced files return undefined. */
export async function vouchedInstalledPluginEntries(registryPath: string): Promise<readonly PluginRegistryEntry[] | undefined> {
  if (!existsSync(registryPath)) return undefined;
  const registry = await readPluginRegistry(registryPath);
  if (registry.pendingReview || registry.plugins.some((entry) => entry.pendingUpdate)) return undefined;
  return registry.plugins;
}

export async function vouchedInstalledPluginIds(registryPath: string): Promise<ReadonlySet<string> | undefined> {
  const entries = await vouchedInstalledPluginEntries(registryPath);
  return entries && new Set(entries.map((entry) => entry.id));
}

interface DecodedPluginRegistry {
  registry: PluginRegistry;
  migratedCount: number;
  out: { devLinkRewritten: boolean; legacyToolGrantsRemoved: boolean; legacyEventOrApprovalGrantsRemoved: boolean };
}

/** Parse, check and migrate in memory; only explicit transactions may persist without overwriting concurrent writers. */
function decodePluginRegistry(bytes: Buffer, registryPath: string): DecodedPluginRegistry {
  const parsed = JSON.parse(bytes.toString("utf-8")) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.plugins)) throw new Error(`Invalid plugin registry: ${registryPath}`);
  if (parsed.version !== undefined && typeof parsed.version !== "number") {
    throw new Error(`Invalid plugin registry version: ${registryPath}`);
  }
  validateRawPluginRegistry(parsed, registryPath);
  let migratedCount = 0;
  const out = { devLinkRewritten: false, legacyToolGrantsRemoved: false, legacyEventOrApprovalGrantsRemoved: false };
  const plugins: PluginRegistryEntry[] = parsed.plugins.map((entry) => {
    const migrated = migrateLegacyEntry(entry, out);
    if (migrated === null) return entry as PluginRegistryEntry;
    migratedCount += 1;
    return migrated;
  });
  const registry: PluginRegistry = { version: parsed.version ?? 1, plugins };
  validatePluginRegistry(registry, registryPath);
  return { registry, migratedCount, out };
}

/** For the home content review: an input whose approval could not bring anything back, because Ave cannot read what it holds. */
export function isDamagedAveHomeInput(key: string, bytes: Buffer): boolean {
  if (key !== "plugins/registry.json") return false;
  try {
    decodePluginRegistry(bytes, key);
    return false;
  } catch {
    return true;
  }
}

export async function readPluginRegistry(registryPath: string): Promise<PluginRegistry> {
  logPluginLifecycle("debug", { pluginId: "<registry>", phase: PluginPhase.DISCOVERY_START, registryPath }, "registry read");
  // One verified buffer. An absent first-boot registry means empty state; other read failures remain errors. A registry pending
  // review activates nothing and vouches for nothing, so no sweep prunes what it names.
  const input = await readAveHomeInput(registryPath);
  if (input.status === "absent") {
    logPluginLifecycle("info", { pluginId: "<registry>", phase: PluginPhase.DISCOVERY_SKIP, reason: "first_boot_no_registry" }, "no registry — first boot");
    return { version: 1, plugins: [] };
  }
  if (input.status === "untrusted") {
    logPluginLifecycle("warn", { pluginId: "<registry>", phase: PluginPhase.DISCOVERY_SKIP, reason: "registry_pending_review", registryPath }, "registry is waiting for review");
    return { version: 1, plugins: [], pendingReview: true };
  }
  let decoded: DecodedPluginRegistry;
  try {
    decoded = decodePluginRegistry(input.bytes, registryPath);
  } catch (err) {
    const reason = err instanceof SyntaxError ? "invalid_json" : "invalid_format";
    logPluginLifecycle("error", { pluginId: "<registry>", phase: PluginPhase.DISCOVERY_FAIL, err, reason, registryPath }, "registry malformed");
    throw err;
  }
  const { registry, migratedCount, out } = decoded;
  if (out.devLinkRewritten) {
    // Report dev-link rewrites once because receipt enforcement can make the migrated install fail visibly.
    logPluginLifecycle(
      "warn",
      {
        pluginId: "<registry>",
        phase: PluginPhase.DISCOVERY_START,
        reason: "dev_link_install_source_removed",
        registryPath,
      },
      `registry contained dev-link entries — rewritten to installSource:"local-dev". `
        + `These plugins will fail to load until reinstalled via the marketplace `
        + `or the development-only Settings > Plugin Config > Install from local folder flow.`,
    );
  }
  if (migratedCount > 0) {
    if (out.legacyToolGrantsRemoved) {
      logPluginLifecycle(
        "info",
        {
          pluginId: "<registry>",
          phase: PluginPhase.DISCOVERY_START,
          reason: "legacy_plugin_tool_grants_removed",
          registryPath,
        },
        "registry contained retired pluginAccess.tools grants — removed them",
      );
    }

    if (out.legacyEventOrApprovalGrantsRemoved) {
      logPluginLifecycle(
        "info",
        {
          pluginId: "<registry>",
          phase: PluginPhase.DISCOVERY_START,
          reason: "legacy_plugin_event_approval_grants_removed",
          registryPath,
        },
        "registry contained retired event or approval grants — removed them",
      );
    }

    logPluginLifecycle(
      "info",
      {
        pluginId: "<registry>",
        phase: PluginPhase.DISCOVERY_START,
        reason: "legacy_registry_migrated",
        migratedCount,
        registryPath,
      },
      `registry migrated ${migratedCount} legacy entries`,
    );
  }
  return registry;
}

/**
 * Whether the record can be read, for showing it. Reads only: a record that cannot be read stays as it is. A damaged record
 * that also waits for review is "unreadable", because approving it would not bring the extensions back.
 */
export async function readPluginRegistryState(registryPath: string): Promise<PluginRegistryState> {
  const registry = await readPluginRegistrySnapshot(registryPath);
  return !registry ? "unreadable" : registry.pendingReview ? "pending-review" : "readable";
}

/** Discovery and status share the same damage check. Never return entries decoded from pending bytes. */
export async function readPluginRegistrySnapshot(registryPath: string): Promise<PluginRegistry | undefined> {
  try {
    const registry = await readPluginRegistry(registryPath);
    if (!registry.pendingReview) return registry;
    const info = await stat(registryPath);
    if (!info.isFile() || info.size > AVE_HOME_INPUT_MAX_BYTES) return undefined;
    decodePluginRegistry(await readFile(registryPath), registryPath);
    return registry;
  } catch {
    return undefined;
  }
}

const REGISTRY_ENTRY_KEYS = new Set([
  "id", "manifestPath", "manifestSha256", "enabled", "bundleRefs",
  "approvedPluginAccess", "installSource", "origin", "installedAt", "pendingUpdate",
  "pendingCleanup",
]);
const LEGACY_REGISTRY_ENTRY_KEYS = new Set([...REGISTRY_ENTRY_KEYS, "installedBy", "_devLinked"]);

function validateRawPluginRegistry(value: Record<string, unknown>, registryPath: string): void {
  assertOnlyKeys(value, new Set(["version", "plugins"]), `plugin registry: ${registryPath}`);
  if (value.version !== undefined && value.version !== 1) {
    throw new Error(`Invalid plugin registry version: ${registryPath}`);
  }
  for (const entry of value.plugins as unknown[]) validateRegistryEntry(entry, registryPath, true);
}

function validateRegistryEntry(
  value: unknown,
  registryPath: string,
  allowLegacy: boolean,
): asserts value is LegacyRegistryEntry {
  if (!isRecord(value)
    || typeof value.id !== "string"
    || value.id.length === 0
    || typeof value.manifestPath !== "string"
    || value.manifestPath.length === 0) {
    throw new Error(`Invalid plugin registry entry: ${registryPath}`);
  }
  assertSafeArtifactSlug(value.id);
  assertOnlyKeys(
    value,
    allowLegacy ? LEGACY_REGISTRY_ENTRY_KEYS : REGISTRY_ENTRY_KEYS,
    `plugin registry entry '${value.id}'`,
  );
  if (value.manifestSha256 !== undefined && typeof value.manifestSha256 !== "string") {
    throw new Error(`Invalid plugin registry manifest hash: ${value.id}`);
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error(`Invalid plugin registry enabled flag: ${value.id}`);
  }
  if (value.bundleRefs !== undefined && !isStringArray(value.bundleRefs)) {
    throw new Error(`Invalid plugin registry bundle references: ${value.id}`);
  }
  if (value.installedBy !== undefined && value.installedBy !== "admin" && value.installedBy !== "user") {
    throw new Error(`Invalid legacy plugin registry installedBy: ${value.id}`);
  }
  if (value._devLinked !== undefined && typeof value._devLinked !== "boolean") {
    throw new Error(`Invalid legacy plugin registry _devLinked: ${value.id}`);
  }
  const allowedInstallSources = allowLegacy
    ? new Set(["admin", "user", "local-dev", "dev-link"])
    : new Set(["admin", "user", "local-dev"]);
  if (value.installSource !== undefined || Object.prototype.hasOwnProperty.call(value, "installSource")) {
    if (typeof value.installSource !== "string" || !allowedInstallSources.has(value.installSource)) {
      throw new Error(`Invalid plugin registry install source: ${value.id}`);
    }
  }
  if (value.approvedPluginAccess !== undefined) validatePluginAccess(value.approvedPluginAccess, value.id, allowLegacy);
  if (value.origin !== undefined) validateOrigin(value.origin, value.id);
  if (value.installedAt !== undefined && (typeof value.installedAt !== "string" || value.installedAt.length === 0)) {
    throw new Error(`Invalid plugin registry install stamp: ${value.id}`);
  }
  if (value.pendingUpdate !== undefined) validatePendingUpdate(value.pendingUpdate, value.id);
  if (value.pendingCleanup !== undefined) validatePendingCleanup(value.pendingCleanup, value.id);
}

const ORIGIN_SOURCE_KINDS = new Set(["official", "managed", "custom", "direct"]);
const ORIGIN_RUNGS = new Set(["release", "archive", "tree", "folder", "legacy"]);

function validateOrigin(value: unknown, pluginId: string): void {
  if (!isRecord(value)) throw new Error(`Invalid plugin registry origin: ${pluginId}`);
  assertOnlyKeys(
    value,
    new Set(["sourceId", "sourceOrigin", "commit", "packagePath", "version", "rung", "artifactSha256", "installedAt"]),
    `origin for '${pluginId}'`,
  );
  // Folder pins use revisions; other source rungs use commit hashes.
  const commitOk = typeof value.commit === "string"
    && (value.rung === "folder" ? /^local-[a-f0-9]{64}$/.test(value.commit) : /^[a-f0-9]{40}$/.test(value.commit));
  const folderOriginOk = value.rung !== "folder" || value.sourceOrigin !== "official";
  const digestOk = value.rung === "legacy"
    ? value.artifactSha256 === null
    : typeof value.artifactSha256 === "string" && /^[a-f0-9]{64}$/.test(value.artifactSha256);
  if (typeof value.sourceId !== "string" || value.sourceId.length === 0
    || typeof value.sourceOrigin !== "string" || !ORIGIN_SOURCE_KINDS.has(value.sourceOrigin)
    || !commitOk || !folderOriginOk
    || typeof value.packagePath !== "string"
    || typeof value.version !== "string" || value.version.length === 0
    || typeof value.rung !== "string" || !ORIGIN_RUNGS.has(value.rung)
    || !digestOk
    || typeof value.installedAt !== "string") {
    throw new Error(`Invalid plugin registry origin: ${pluginId}`);
  }
}

function validatePendingCleanup(value: unknown, pluginId: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Invalid plugin registry pending cleanup: ${pluginId}`);
  }
  const paths = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) throw new Error(`Invalid plugin registry pending cleanup: ${pluginId}`);
    assertOnlyKeys(item, new Set(["kind", "path"]), `pending cleanup for '${pluginId}'`);
    if ((item.kind !== "obsolete-artifact" && item.kind !== "obsolete-local-backup")
      || typeof item.path !== "string"
      || item.path.length === 0
      || paths.has(item.path)) {
      throw new Error(`Invalid plugin registry pending cleanup: ${pluginId}`);
    }
    paths.add(item.path);
  }
}

function validatePendingUpdate(value: unknown, pluginId: string): void {
  if (!isRecord(value)) throw new Error(`Invalid plugin registry pending update: ${pluginId}`);
  assertOnlyKeys(
    value,
    new Set(["kind", "previousManifestFileSha256", "previousReceiptRaw", "recoveryBackupDir", "recoveryBackupMode"]),
    `pending update for '${pluginId}'`,
  );
  if (value.kind !== "marketplace" && value.kind !== "local-dev") {
    throw new Error(`Invalid plugin registry pending update kind: ${pluginId}`);
  }
  if (value.previousManifestFileSha256 !== null
    && (typeof value.previousManifestFileSha256 !== "string"
      || !/^[a-f0-9]{64}$/.test(value.previousManifestFileSha256))) {
    throw new Error(`Invalid plugin registry pending manifest hash: ${pluginId}`);
  }
  if (value.previousReceiptRaw !== null && typeof value.previousReceiptRaw !== "string") {
    throw new Error(`Invalid plugin registry pending receipt: ${pluginId}`);
  }
  if (value.recoveryBackupDir !== undefined && typeof value.recoveryBackupDir !== "string") {
    throw new Error(`Invalid plugin registry recovery backup path: ${pluginId}`);
  }
  if (value.recoveryBackupMode !== undefined
    && value.recoveryBackupMode !== "rename"
    && value.recoveryBackupMode !== "copy") {
    throw new Error(`Invalid plugin registry recovery backup mode: ${pluginId}`);
  }
  if ((value.recoveryBackupDir === undefined) !== (value.recoveryBackupMode === undefined)) {
    throw new Error(`Incomplete plugin registry recovery backup metadata: ${pluginId}`);
  }
}

function validatePluginAccess(value: unknown, pluginId: string, allowLegacy: boolean): void {
  if (!isRecord(value)) throw new Error(`Invalid plugin registry access grant: ${pluginId}`);
  assertOnlyKeys(value, new Set(allowLegacy ? ["plugins", "agentApprovalScopes"] : ["plugins"]), `plugin access for '${pluginId}'`);
  if (value.agentApprovalScopes !== undefined && !isStringArray(value.agentApprovalScopes)) {
    throw new Error(`Invalid legacy plugin approval scopes: ${pluginId}`);
  }
  if (!Array.isArray(value.plugins)) throw new Error(`Invalid plugin access targets: ${pluginId}`);
  for (const target of value.plugins) {
    // Accept only known historical grants during migration, then validate the stripped shape.
    if (allowLegacy && target === null) continue;
    if (!isRecord(target) || typeof target.pluginId !== "string" || target.pluginId.length === 0) {
      throw new Error(`Invalid plugin access target: ${pluginId}`);
    }
    assertOnlyKeys(target, new Set(allowLegacy ? ["pluginId", "tools", "events"] : ["pluginId"]), `plugin access target for '${pluginId}'`);
    if (target.events !== undefined && !isStringArray(target.events)) {
      throw new Error(`Invalid legacy plugin access events: ${pluginId}`);
    }
    if (target.tools !== undefined && !isStringArray(target.tools)) {
      throw new Error(`Invalid legacy plugin access tools: ${pluginId}`);
    }
  }
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: Set<string>, context: string): void {
  const unsupported = Object.keys(value).find((key) => !allowed.has(key));
  if (unsupported) throw new Error(`Unsupported ${context} field: ${unsupported}`);
}

function validatePluginRegistry(registry: PluginRegistry, registryPath: string): void {
  if (registry.version !== 1 || !Array.isArray(registry.plugins)) {
    throw new Error(`Invalid plugin registry: ${registryPath}`);
  }
  const ids = new Set<string>();
  for (const entry of registry.plugins) {
    validateRegistryEntry(entry, registryPath, false);
    if (ids.has(entry.id)) throw new Error(`Duplicate plugin registry entry: ${entry.id}`);
    ids.add(entry.id);
  }
}

export function validatePluginRegistryEntries(
  entries: unknown[],
  context: string,
): asserts entries is PluginRegistryEntry[] {
  validatePluginRegistry({ version: 1, plugins: entries as PluginRegistryEntry[] }, context);
}

function canonicalizePluginRegistry(registry: PluginRegistry): PluginRegistry {
  return {
    version: registry.version,
    plugins: [...registry.plugins].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  };
}

export function resolveManifestPathsFromRegistry(
  registryPath: string,
  entries: PluginRegistryEntry[],
): string[] {
  const pluginsRoot = dirname(registryPath);
  // Keep inactive manifests discoverable without instantiating them; apply the same trust-root checks as load plans.
  return entries
    .filter((entry) => entry.pendingUpdate === undefined)
    .flatMap((entry) => {
      const trusted = resolveTrustedRegistryManifestPath(entry.manifestPath, pluginsRoot);
      if (trusted === null) {
        logPluginLifecycle(
          "warn",
          {
            pluginId: entry.id,
            phase: PluginPhase.DISCOVERY_SKIP,
            reason: "untrusted_manifest_path",
            manifestPath: entry.manifestPath,
          },
          "ignoring untrusted registry manifest path",
        );
        return [];
      }
      return [trusted];
    });
}

// Serialize in-process contenders before cross-process locking; absent registry means empty, empty bytes mean corruption.

const registryMutationContext = new AsyncLocalStorage<ReadonlySet<string>>();

async function withRegistryTransaction<T>(
  registryPath: string,
  mutator: (registry: PluginRegistry) => T,
): Promise<T> {
  const key = resolve(registryPath);
  return withInProcessFileQueue(key, async () => {
    try {
      const committed = await withAveHomeAuthorityLock(
        `${key}.lock-anchor`,
        async () => {
          // A registry pending review is never rewritten from its empty view.
          assertAveHomeInputWritable(key);
          const registry = await readPluginRegistry(key);
          const inherited = registryMutationContext.getStore() ?? new Set<string>();
          const result = registryMutationContext.run(
            new Set([...inherited, key]),
            () => mutator(registry),
          );
          if (result !== null
            && (typeof result === "object" || typeof result === "function")
            && typeof (result as { then?: unknown }).then === "function") {
            void Promise.resolve(result).catch(() => undefined);
            throw new Error("Plugin registry mutator must be synchronous");
          }
          validatePluginRegistry(registry, key);
          const canonical = canonicalizePluginRegistry(registry);
          const content = `${JSON.stringify(canonical, null, 2)}\n`;
          try {
            await writeAveHomeAuthorityFileAsync(key, content, 0o600);
          } catch (error) {
            if (!isCommittedAtomicWriteError(error)) throw error;
            const persisted = await readFile(key, "utf-8");
            if (persisted !== content) throw error;
            logPluginLifecycle(
              "warn",
              {
                pluginId: "<registry>",
                phase: PluginPhase.DISCOVERY_FAIL,
                reason: "registry_atomic_commit_sync_unconfirmed",
                registryPath: key,
              },
              "registry atomic rename committed; exact bytes verified after parent directory sync failure",
            );
          }
          return { content, mutationResult: result };
        },
        process.platform === "win32" ? { createTarget: false } : undefined,
      );
      return committed.mutationResult;
    } catch (error) {
      if (!(error instanceof FileLockReleaseError)) throw error;
      const committed = error.result as { content: string; mutationResult: T };
      const persisted = await readFile(key, "utf-8");
      if (persisted !== committed.content) throw error;
      logPluginLifecycle(
        "warn",
        {
          pluginId: "<registry>",
          phase: PluginPhase.DISCOVERY_FAIL,
          err: error.releaseError,
          reason: "registry_lock_release_failed_after_commit",
          registryPath: key,
        },
        "registry commit completed but lock release failed; exact bytes verified and stale-lock recovery may be required",
      );
      return committed.mutationResult;
    }
  });
}

/** Serialize every registry mutation through this atomic read/mutate/write transaction. */
export function updatePluginRegistry<T = void>(
  registryPath: string,
  mutator: (registry: PluginRegistry) => T,
): Promise<T> {
  if ((registryMutationContext.getStore()?.size ?? 0) > 0) {
    throw new Error("Nested plugin registry mutation is not allowed");
  }
  return withInstalledStateMutation(() => withRegistryTransaction(registryPath, mutator));
}

/**
 * Try a save up to three times while another program holds the registry file, which only Windows refuses for. For a save
 * that nobody repeats later; the caller judges anew in `save`, which runs once per try.
 */
export async function repeatLockedRegistrySave(save: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await save();
    } catch (error) {
      if (attempt >= 3 || process.platform !== "win32" || !isTransientFsLockError(error)) throw error;
      await sleep(50 * attempt);
    }
  }
}

export function migratePluginRegistry(registryPath: string): Promise<void> {
  return updatePluginRegistry(registryPath, () => undefined);
}
