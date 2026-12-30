import { proveRemoval, removeContent } from "./removal.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { contributionTrustPath, PluginContributionTrustStore, type PluginContributionTrustKind } from "../../plugins/plugin-contribution-trust.js";
import type { PendingWorkspaceRootRemoval } from "../../permissions/permission-settings-store.js";
import type { LocalExecution, LocalExecutionCandidate } from "./local-execution.js";
import type { LocalExtensionCandidate, LocalExtensionExecution } from "./local-extension-execution.js";
import type { HookComponentConsent, McpComponentConsent } from "../../shared/git-marketplace.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { projectRootEquals } from "../../shared/project-identity.js";
import { isRecord } from "../../shared/is-record.js";
import { watch, type FSWatcher } from "node:fs";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { ConversationActivityCoordinator } from "../../engine/conversation-activity-coordinator.js";
import type { SkillStore, LocalStandaloneSkill } from "../../main/skill-store.js";
import type { AgentProfileStore } from "../../main/agent-profile-store.js";
import type { PersonaPromptStore } from "../../main/persona-prompt-store.js";
import { aveHome, isAveHomeConfigurationRefused } from "../../shared/ave-home.js";
import { appVersionSatisfiesMin } from "../../shared/semver-compare.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../../plugins/marketplace-artifact-limits.js";
import { scrubDiagnosticSecrets } from "../../shared/dlp.js";
import { MarketplaceError } from "../errors.js";
import { folderPolicyBlock, type PolicySource } from "../sources/policy.js";
import type { FolderTree } from "../sources/folder-tree.js";
import { captureLocalCandidate, localFolderIsCurrent, localFolderRegistrationIdentity, openLocalFolder, type LocalFolderKind } from "./local-content-capture.js";
import type { LocalContentOrigin, LocalExtensionText } from "./local-content-origin.js";
import type { InstalledAgentPlugin } from "./service.js";
import { stageAgentPluginRecord } from "./store.js";
import type { LocalApprovedComponent, LocalContentSourceView, LocalExtensionConsent } from "../../shared/plugin-studio.js";

const WATCH_DELAY_MS = 200;
const SOURCE_LIMIT = 32;
const CAPTURED_BYTES_LIMIT = 64 * 1024 * 1024;
const SOURCE_REGISTRY = openFeatureNamespace("plugins", undefined, { role: "authority" });
const SOURCE_REGISTRY_FILE = "local-content.json";

interface WorkspaceBinding { path: string; physicalPath: string; identity: string }

interface LocalRegistration {
  path: string;
  kind: LocalFolderKind;
  physicalPath: string | null;
  identity: string | null;
  workspace?: WorkspaceBinding;
  networkConsented: boolean;
  studioDraft?: string;
}

function parseRegistrations(bytes: Buffer): LocalRegistration[] {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(value) || value.length > SOURCE_LIMIT || value.some((row) => !isRecord(row)
    || typeof row.path !== "string" || (row.physicalPath !== null && typeof row.physicalPath !== "string")
    || (row.identity !== null && (typeof row.identity !== "string" || !/^[0-9]+:[0-9]+$/u.test(row.identity)))
    || ((row.physicalPath === null || row.identity === null) && row.workspace === undefined)
    || (row.workspace !== undefined && (!isRecord(row.workspace) || typeof row.workspace.path !== "string"
      || typeof row.workspace.physicalPath !== "string" || typeof row.workspace.identity !== "string"
      || !/^[0-9]+:[0-9]+$/u.test(row.workspace.identity)))
    || (row.kind !== "mixed" && row.kind !== "skills" && row.kind !== "plugins")
    || typeof row.networkConsented !== "boolean" || (row.studioDraft !== undefined && typeof row.studioDraft !== "string"))) {
    throw new Error("Local content registry is invalid");
  }
  return value as LocalRegistration[];
}

type Capture = NonNullable<Awaited<ReturnType<typeof captureLocalCandidate>>>;
type CapturedExecution = LocalExecutionCandidate["content"];
interface PackageObservation { key: string; folder: FolderTree; content?: CapturedExecution }
interface DirectoryWatch { watcher?: FSWatcher; sources: Set<string>; retryAvailable: boolean }

interface LocalSource {
  id: string;
  path: string;
  kind: LocalFolderKind;
  networkConsented: boolean;
  root?: FolderTree;
  registration?: LocalRegistration;
  workspaceRoot?: FolderTree;
  admitted?: boolean;
  automatic?: boolean;
  missingRoot?: boolean;
  studioGuard?: () => Promise<() => Promise<void>>;
  warning?: string;
  captureFailed?: boolean;
  failedCandidates?: Set<string>;
  unavailableChildren: Set<string>;
  candidates: Map<string, { folder: FolderTree; capture: Capture; bytes: number }>;
}

interface LocalContentOptions {
  execution?: LocalExecution;
  extensions?: LocalExtensionExecution;
  activity: Pick<ConversationActivityCoordinator, "isBusy" | "onIdle">;
  skills: SkillStore;
  agents: AgentProfileStore;
  prompts: PersonaPromptStore;
  policy: PolicySource;
  checkFiles(files: readonly { path: string; data: Buffer }[]): Promise<void>;
  onPublished(): void;
  workspaceAllowed?(workspace: string): boolean;
  studioGuard?(name: string): () => Promise<() => Promise<void>>;
}

function localId(value: string): string {
  return `local-${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

function localSourceId(kind: LocalFolderKind, path: string, workspace?: string): string {
  return localId(`${kind}\0${workspace ?? ""}\0${path}`);
}

function readRegistrations(): LocalRegistration[] {
  const stored = readAveHomeInputSync(join(SOURCE_REGISTRY.dir, SOURCE_REGISTRY_FILE), { requireRegularFile: true });
  if (stored.status !== "trusted" && stored.status !== "absent") {
    throw new Error("Local content registry needs Home Trust review");
  }
  return stored.status === "trusted" ? parseRegistrations(stored.bytes) : [];
}

function removedWorkspaceSources(intent: PendingWorkspaceRootRemoval, entries: readonly LocalRegistration[]): Set<string> {
  return new Set(entries.flatMap(({ kind, path, workspace }) =>
    workspace && (projectRootEquals(intent.storedPath, workspace.path)
      || projectRootEquals(intent.runtimePath, workspace.physicalPath))
      ? [localSourceId(kind, path, workspace.path)] : []));
}

function isExplicitWorkspaceRemoval(intent: PendingWorkspaceRootRemoval): boolean {
  return intent.source === CHANNELS.workspace.removeRoot || intent.source === "permission-slash";
}

/** Resume durable cleanup before the live local content runtime opens its stores. */
export async function forgetRemovedWorkspaceReceipts(intent: PendingWorkspaceRootRemoval): Promise<void> {
  if (!isExplicitWorkspaceRemoval(intent)) return;
  await forgetSavedReceipts(removedWorkspaceSources(intent, readRegistrations()));
}

async function forgetSavedReceipts(
  sources: ReadonlySet<string>,
  kinds: readonly PluginContributionTrustKind[] = ["hook", "mcpServer", "extensionEntry"],
): Promise<void> {
  if (!sources.size) return;
  for (const kind of kinds) {
    const store = new PluginContributionTrustStore(kind, await contributionTrustPath(kind, true));
    await store.reconcileLocalReceipts(({ sourceId }) => !sources.has(sourceId));
  }
}

function missing(error: unknown): boolean {
  return error instanceof MarketplaceError && error.code === "SOURCE_LOCAL_UNREADABLE" && error.detail?.reason === "not-found";
}

function message(error: unknown): string {
  return scrubDiagnosticSecrets(error instanceof Error ? error.message : "Local content could not be read");
}

export class LocalContent {
  private readonly sources = new Map<string, LocalSource>();
  private readonly windows = process.platform === "win32";
  private readonly recursiveWatch = this.windows || process.platform === "darwin";
  private readonly watchers = new Map<string, DirectoryWatch>();
  private readonly dirtySources = new Set<string>();
  private readonly revoking = new Set<string>();
  private tail = Promise.resolve();
  private closed = false;
  private pending: (() => void) | undefined;
  private executableReload?: AbortController;
  private builds: LocalExtensionCandidate[] = [];
  private policyCheck?: Promise<void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: LocalContentOptions) {
    this.unsubscribe = options.activity.onIdle(() => {
      this.reloadWhenIdle(this.windows);
      this.publishWhenIdle();
    });
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => {
      if (this.closed) throw new Error("Local content runtime has closed");
      return work();
    });
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private policyAllows(path: string): boolean {
    const { load } = this.options.policy;
    return !isAveHomeConfigurationRefused(aveHome()) && load.ok && !folderPolicyBlock(load.policy, path);
  }

  private checkPolicy = (): Promise<void> => {
    this.policyCheck ??= this.options.policy.check().then((update) => {
      if (update) this.options.policy.apply(update);
      this.options.execution?.retireUnavailable();
      this.options.extensions?.retireUnavailable();
    }).finally(() => { this.policyCheck = undefined; });
    return this.policyCheck;
  };

  private sourceIsAdmitted(source: LocalSource): boolean {
    const root = source.root;
    const physicalPath = root?.root.path ?? source.registration?.physicalPath;
    const workspace = source.registration?.workspace;
    return source.admitted !== false && !this.revoking.has(source.id)
      && this.policyAllows(source.path) && (!physicalPath || this.policyAllows(physicalPath))
      && (!workspace || (this.options.workspaceAllowed?.(workspace.path) === true
        && this.options.workspaceAllowed(workspace.physicalPath)
        && (!source.workspaceRoot || localFolderIsCurrent(source.workspaceRoot))))
      && (!root || localFolderIsCurrent(root));
  }

  private packagePolicyAllows(source: LocalSource, child: string, physicalPath: string): boolean {
    return this.policyAllows(child ? join(source.path, child) : source.path) && this.policyAllows(physicalPath);
  }

  private candidateIsAdmitted(source: LocalSource, key: string, folder: FolderTree): boolean {
    return !source.unavailableChildren.has(key)
      && this.packagePolicyAllows(source, key, folder.root.path) && localFolderIsCurrent(folder);
  }

  async restore(discoveryRoot?: string): Promise<void> {
    for (const entry of readRegistrations()) {
      const id = localSourceId(entry.kind, entry.path, entry.workspace?.path);
      const studioGuard = entry.studioDraft === undefined ? undefined : this.options.studioGuard?.(entry.studioDraft);
      if (entry.studioDraft !== undefined && !studioGuard) throw new Error("Studio source has no completed-write guard");
      this.sources.set(id, { ...entry, id, candidates: new Map(), unavailableChildren: new Set(),
        registration: entry, studioGuard, automatic: entry.physicalPath === null });
    }
    if (discoveryRoot) for (const kind of ["skills", "plugins"] as const) {
      const path = join(discoveryRoot, kind);
      const id = localSourceId(kind, path);
      if (this.sources.has(id)) continue;
      if (this.sources.size >= SOURCE_LIMIT) throw new Error("Too many local content roots");
      this.sources.set(id, { id, path, kind, candidates: new Map(), unavailableChildren: new Set(),
        networkConsented: false, automatic: true });
    }
    await this.serialize(() => this.refresh());
  }

  private async persist(detachedId?: string): Promise<void> {
    const entries = [...this.sources.values()].flatMap(({ registration }) => registration ? [registration] : []);
    if (detachedId === undefined) {
      await SOURCE_REGISTRY.writeJson(SOURCE_REGISTRY_FILE, entries);
      return;
    }
    const path = join(SOURCE_REGISTRY.dir, SOURCE_REGISTRY_FILE);
    const before = readAveHomeInputSync(path, { requireRegularFile: true });
    if (before.status !== "trusted") throw new Error("Local content registry is unavailable for unlink");
    const proof = await proveRemoval({ kind: "replace", path, previous: before.bytes, body: `${JSON.stringify(entries, null, 2)}\n` },
      () => this.revoking.has(detachedId) && !this.sources.has(detachedId));
    if (!proof) throw new Error("Local source changed before unlink");
    await removeContent(proof);
  }

  private async open(source: LocalSource, path: string): Promise<FolderTree> {
    if (!this.policyAllows(path)) throw new Error("Managed policy refused the local folder");
    const folder = await openLocalFolder(path, { networkConsented: source.networkConsented, studio: !!source.studioGuard });
    if (!this.policyAllows(folder.root.path)) throw new Error("Managed policy refused the linked folder target");
    return folder;
  }

  add(path: string, kind: LocalFolderKind, options?: { networkConsented?: boolean; studioGuard?: LocalSource["studioGuard"]; studioDraft?: string; automatic?: boolean; workspace?: string }): Promise<LocalContentSourceView> {
    return this.serialize(async () => {
      const id = localSourceId(kind, path, options?.workspace);
      const existing = this.sources.get(id);
      if (existing) {
        await this.refresh();
        return this.view(existing);
      }
      if (this.sources.size >= SOURCE_LIMIT) throw new Error("Too many local content roots");
      const source: LocalSource = {
        id, path, kind, candidates: new Map(), unavailableChildren: new Set(), networkConsented: options?.networkConsented === true,
        automatic: options?.automatic, studioGuard: options?.studioGuard,
      };
      await this.checkPolicy();
      if (options?.workspace) {
        source.workspaceRoot = await this.admitWorkspace(options.workspace);
      }
      if (!source.automatic || options?.workspace) {
        if (!source.automatic) source.root = await this.open(source, path);
        const workspaceRoot = source.workspaceRoot;
        const workspace = workspaceRoot && options?.workspace ? { path: options.workspace,
          physicalPath: workspaceRoot.root.path, identity: localFolderRegistrationIdentity(workspaceRoot) } : undefined;
        source.registration = { path, kind, networkConsented: source.networkConsented,
          physicalPath: source.root?.root.path ?? null, identity: source.root ? localFolderRegistrationIdentity(source.root) : null,
          ...(workspace ? { workspace } : {}),
          ...(options?.studioDraft ? { studioDraft: options.studioDraft } : {}) };
      }
      this.sources.set(id, source);
      if (source.registration) {
        try { await this.persist(); }
        catch (error) { this.sources.delete(id); throw error; }
      }
      await this.refresh();
      logPermissionEvent("local_content_linked", { sourceId: permissionLogId(id, "local-source"), scope: source.registration?.workspace ? "project" : "profile", source: source.studioGuard ? "studio" : source.automatic ? "discovered" : "linked" });
      return this.view(source);
    });
  }

  detach(id: string): Promise<LocalContentSourceView[]> {
    const source = this.sources.get(id);
    if (source) {
      this.revoking.add(id);
      this.pruneWatches(id);
      this.dirtySources.delete(id);
    }
    this.executableReload?.abort(new Error("Local source was unlinked"));
    this.pending = undefined;
    const retired = Promise.all([this.options.execution?.withdraw(id), this.options.extensions?.withdraw(id, true)]);
    void retired.catch(() => undefined);
    return this.serialize(async () => {
      await retired;
      if (this.options.execution) {
        await this.options.execution.reconcileReceipts(({ sourceId }) => sourceId === id ? undefined : "unobserved");
      } else {
        await forgetSavedReceipts(new Set([id]), ["hook", "mcpServer"]);
      }
      if (!this.options.extensions) await forgetSavedReceipts(new Set([id]), ["extensionEntry"]);
      this.sources.delete(id);
      if (source?.registration) {
        try { await this.persist(id); }
        catch (error) { this.sources.set(id, source); throw error; }
      }
      if (source) logPermissionEvent("local_content_unlinked", { sourceId: permissionLogId(id, "local-source"), scope: source.registration?.workspace ? "project" : "profile" });
      this.revoking.delete(id);
      await this.refresh();
      return this.list();
    });
  }

  forgetWorkspaceReceipts(intent: PendingWorkspaceRootRemoval): Promise<void> {
    if (!isExplicitWorkspaceRemoval(intent)) return Promise.resolve();
    this.executableReload?.abort(new Error("Local workspace was removed"));
    return this.serialize(async () => {
      const sources = removedWorkspaceSources(intent, readRegistrations());
      if (!sources.size) return;
      if (this.options.execution) {
        await this.options.execution.reconcileReceipts(({ sourceId }) => sources.has(sourceId) ? undefined : "unobserved");
        await Promise.all([...sources].map((id) => this.options.execution?.withdraw(id)));
      } else {
        await forgetSavedReceipts(sources, ["hook", "mcpServer"]);
      }
      if (this.options.extensions) {
        await Promise.all([...sources].map((id) => this.options.extensions?.withdraw(id, true)));
      } else {
        await forgetSavedReceipts(sources, ["extensionEntry"]);
      }
    });
  }

  list(workspace?: string): LocalContentSourceView[] {
    this.options.extensions?.retireUnavailable();
    return [...this.sources.values()].filter((source) => !source.registration?.workspace
      || projectRootEquals(workspace, source.registration.workspace.path)).map((source) => this.view(source));
  }

  reload(workspace?: string): Promise<LocalContentSourceView[]> {
    const signal = this.beginExecutableReload();
    return this.serialize(async () => {
      signal.throwIfAborted();
      const candidates = await this.refresh(true);
      await this.options.extensions?.replace(this.builds, workspace, signal);
      const execution = this.options.execution;
      if (execution) {
        for (const { source, key, item } of candidates) {
          signal.throwIfAborted();
          if (!item.source.isCurrent(workspace) || source.captureFailed || source.failedCandidates?.has(key)) continue;
          try { await execution.replace(item, signal); }
          catch (error) {
            signal.throwIfAborted();
            source.warning = message(error);
          }
        }
        const present = new Set(candidates.map(({ item }) => item.name));
        await execution.removeMissing(present, workspace, signal);
        this.options.onPublished();
      }
      return this.list(workspace);
    });
  }

  decideExtension(
    id: string, decision: LocalExtensionConsent, workspace: string | undefined,
    confirm: Parameters<LocalExtensionExecution["decide"]>[4],
  ): Promise<LocalContentSourceView[]> {
    const signal = this.executableReload?.signal;
    return this.serialize(async () => {
      if (!signal || !this.options.extensions) throw new Error("Local extension review is unavailable");
      await this.checkPolicy();
      await this.options.extensions.decide(id, decision, workspace, signal, confirm);
      this.options.onPublished();
      return this.list(workspace);
    });
  }

  approveExecution(id: string, selected: readonly (McpComponentConsent | HookComponentConsent)[], workspace?: string): Promise<LocalContentSourceView[]> {
    const signal = this.executableReload?.signal;
    return this.serialize(async () => {
      if (!signal || !this.options.execution) throw new Error("Local component review is unavailable");
      signal.throwIfAborted();
      await this.checkPolicy();
      await this.options.execution.approve(id, selected, workspace, signal);
      this.options.onPublished();
      return this.list(workspace);
    });
  }

  revokeComponent(pluginId: string, kind: LocalApprovedComponent["kind"], localId: string, workspace?: string): Promise<void> {
    return this.serialize(async () => {
      if (!this.options.execution) throw new Error("Local execution is unavailable");
      try {
        await this.options.execution.revokeComponent(pluginId, kind, localId, workspace);
      } finally {
        this.options.onPublished();
      }
    });
  }

  private beginExecutableReload(): AbortSignal {
    this.executableReload?.abort(new Error("Local reload was superseded"));
    this.options.execution?.invalidateReviews();
    this.executableReload = new AbortController();
    return this.executableReload.signal;
  }

  close(): Promise<void> {
    this.closed = true;
    this.executableReload?.abort(new Error("Local content runtime has closed"));
    const executionClosed = this.options.execution?.close();
    void this.options.extensions?.withdraw().catch(() => undefined);
    this.unsubscribe();
    clearTimeout(this.timer);
    this.sources.clear();
    this.pending = undefined;
    this.dirtySources.clear();
    for (const { watcher } of this.watchers.values()) watcher?.close();
    this.watchers.clear();
    return executionClosed ?? Promise.resolve();
  }

  private view(source: LocalSource): LocalContentSourceView {
    const extensionBuilds = this.options.extensions?.reviews(source.id);
    const extensionWarning = !this.options.extensions && [...source.candidates.values()].some(({ capture }) => capture.kind === "extension")
      ? "Extension builds were captured, but linked extension activation is unavailable."
      : undefined;
    const warning = [source.warning, extensionWarning, this.options.execution?.warning(source.id)].filter(Boolean).join(" ");
    return {
      id: source.id, path: source.path, scope: source.registration?.workspace ? "project" : "profile", automatic: source.automatic === true && !source.registration,
      candidates: [...source.candidates.values()].map(({ capture }) => capture.kind === "plugin" ? capture.record.descriptor().name : capture.name),
      ...(warning ? { warning: message(new Error(warning)) } : {}),
      approvedComponents: this.options.execution?.approvedComponents(source.id) ?? [],
      reviews: this.options.execution?.reviews(source.id) ?? [],
      ...(extensionBuilds?.length ? { extensionBuilds } : {}),
    };
  }

  private watchDirectory(source: LocalSource, path: string, paths: Set<string>, identity?: string): void {
    if (this.closed || this.revoking.has(source.id)) return;
    const key = identity === undefined ? path : `root\0${identity}`;
    // A watch that fails during capture must not be reopened by the same source scan.
    if (paths.has(key)) return;
    paths.add(key);
    const entry: DirectoryWatch = this.watchers.get(key) ?? { sources: new Set(), retryAvailable: true };
    entry.sources.add(source.id);
    if (entry.watcher) return;
    try {
      // Windows may refuse to rename or delete the watched root itself. Unlink or
      // close Ave to release the handle. Entries inside the root can still change.
      const watcher = watch(path, { persistent: false, recursive: identity !== undefined }, () => {
        if (entry.watcher !== watcher) return;
        entry.retryAvailable = true;
        this.markWatchDirty(entry.sources);
      });
      entry.watcher = watcher;
      this.watchers.set(key, entry);
      watcher.on("error", () => {
        if (this.watchers.get(key) !== entry || entry.watcher !== watcher) return;
        entry.watcher = undefined;
        watcher.close();
        // A replacement that fails without delivering a change must not loop.
        if (!entry.retryAvailable) return;
        entry.retryAvailable = false;
        this.markWatchDirty(entry.sources);
      });
    } catch {
      // Manual reload remains available when watchers cannot be opened.
    }
  }

  private markWatchDirty(sources: ReadonlySet<string>): void {
    if (this.closed || !sources.size) return;
    for (const id of sources) this.dirtySources.add(id);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.reloadWhenIdle();
    }, WATCH_DELAY_MS);
    this.timer.unref();
  }

  private pruneWatches(id: string, retained?: ReadonlySet<string>): void {
    for (const [key, { watcher, sources }] of this.watchers) {
      if (retained?.has(key)) continue;
      sources.delete(id);
      if (sources.size) continue;
      watcher?.close();
      this.watchers.delete(key);
    }
  }

  private reloadWhenIdle(discoverMissing = false): void {
    if (this.closed || this.options.activity.isBusy()) return;
    if (!discoverMissing && (this.timer || !this.dirtySources.size)) return;
    void this.serialize(async () => {
      if (this.options.activity.isBusy()) return;
      const dirty = new Set<string>();
      if (!this.timer) {
        for (const id of this.dirtySources) dirty.add(id);
        this.dirtySources.clear();
      }
      if (dirty.size || (discoverMissing && [...this.sources.values()].some((source) => source.missingRoot))) {
        await this.refresh(false, dirty, discoverMissing);
      }
    }).catch((error: unknown) => {
      for (const source of this.sources.values()) source.warning = message(error);
    });
  }

  private async refresh(explicitReload = false, dirty?: ReadonlySet<string>, discoverMissing = false): Promise<Array<{ source: LocalSource; key: string; item: LocalExecutionCandidate }>> {
    if (!dirty) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.dirtySources.clear();
    }
    let shouldPublish = !dirty || dirty.size > 0;
    if (shouldPublish) this.pending = undefined;
    await this.checkPolicy();
    for (const source of this.sources.values()) {
      if (this.closed || this.revoking.has(source.id)) continue;
      const watchDirty = dirty?.has(source.id);
      if (dirty && !watchDirty && !(discoverMissing && source.missingRoot)) continue;
      if (dirty && this.options.activity.isBusy()) {
        if (watchDirty) this.dirtySources.add(source.id);
        continue;
      }
      const wasAdmitted = source.admitted === true;
      const watched = new Set<string>();
      try {
        await this.refreshSource(source, watched, explicitReload);
        shouldPublish ||= wasAdmitted !== (source.admitted === true);
      } finally {
        this.pruneWatches(source.id, watched);
      }
    }
    this.options.execution?.retireUnavailable();
    this.options.extensions?.retireUnavailable();
    if (!shouldPublish) return [];
    const candidates = this.preparePublication();
    this.publishWhenIdle();
    return candidates;
  }

  private async admitWorkspace(path: string): Promise<FolderTree> {
    if (!this.options.workspaceAllowed?.(path)) throw new Error("Workspace admission is required before loading project content");
    const root = await openLocalFolder(path);
    if (!this.options.workspaceAllowed(root.root.path)) throw new Error("Physical workspace is unavailable");
    return root;
  }

  private async refreshSource(source: LocalSource, watched: Set<string>, explicitReload: boolean): Promise<void> {
    source.missingRoot = false;
    source.warning = undefined;
    source.captureFailed = false;
    const failedCandidates = new Set<string>();
    source.failedCandidates = failedCandidates;
    let root: FolderTree;
    try {
      const binding = source.registration?.workspace;
      if (binding) {
        const workspace = await this.admitWorkspace(binding.path);
        if (workspace.root.path !== binding.physicalPath || localFolderRegistrationIdentity(workspace) !== binding.identity) {
          throw new Error("Workspace identity changed; revoke and trust the current workspace again");
        }
        source.workspaceRoot = workspace;
      }
      const previous = source.root;
      root = await this.open(source, source.path);
      const registration = source.registration;
      if ((previous && !sameRoot(previous, root)) || (registration?.physicalPath && (registration.physicalPath !== root.root.path || registration.identity !== localFolderRegistrationIdentity(root)))) {
        source.candidates.clear();
        if (!source.automatic || !explicitReload) {
          throw new Error("Local folder identity changed; reload automatic content or relink the folder");
        }
        source.admitted = false;
        await this.options.execution?.withdraw(source.id);
        await this.checkPolicy();
        if (binding && (!this.options.workspaceAllowed?.(binding.path) || !source.workspaceRoot || !localFolderIsCurrent(source.workspaceRoot))) {
          throw new Error("Workspace admission changed during local reload");
        }
        const readmitted = await this.open(source, source.path);
        if (!sameRoot(root, readmitted)) throw new Error("Local folder changed during reload");
        root = readmitted;
      }
      source.root = root;
      source.admitted = true;
    } catch (error) {
      source.admitted = false;
      source.candidates.clear();
      if ((source.automatic || source.registration?.physicalPath === null) && missing(error) && !source.root) {
        if (this.windows) {
          // Only admitted roots get handles on Windows, so the discovery parent stays movable.
          source.missingRoot = true;
          return;
        }
        const parent = await this.open(source, dirname(source.path)).catch(() => null);
        if (parent) this.watchDirectory(source, parent.root.path, watched);
        else if (source.workspaceRoot) this.watchDirectory(source, source.workspaceRoot.root.path, watched);
        else {
          const ancestor = await this.open(source, dirname(dirname(source.path))).catch(() => null);
          if (ancestor) this.watchDirectory(source, ancestor.root.path, watched);
        }
        return;
      }
      source.warning = message(error);
      return;
    }
    this.watchDirectory(source, root.root.path, watched, this.recursiveWatch ? localFolderRegistrationIdentity(root) : undefined);
    if (!this.recursiveWatch) {
      if (!source.studioGuard && source.path !== root.root.path) this.watchDirectory(source, dirname(source.path), watched);
      if (source.studioGuard) this.watchDirectory(source, dirname(root.root.path), watched);
    }
    const observed = new Map<string, PackageObservation>();
    try {
      const stillComplete = await source.studioGuard?.();
      const direct = await captureLocalCandidate(root, source.kind);
      if (direct || source.studioGuard || source.candidates.has("")) {
        const content = await this.acceptCandidate(source, "", root, direct, watched, stillComplete);
        observed.set(this.executionName(source, "", root, root), { key: "", folder: root, content });
        for (const key of source.candidates.keys()) if (key !== "") source.candidates.delete(key);
      } else {
        observed.set(this.executionName(source, "", root, root), { key: "", folder: root, content: undefined });
        await this.captureChildren(source, root, watched, observed, failedCandidates);
      }
    } catch (error) {
      source.warning = message(error);
      source.captureFailed = true;
    }
    await this.checkPolicy();
    if (!this.sourceIsAdmitted(source)) {
      watched.clear();
      return;
    }
    // Retain the admitted root even when parsing failed so the next save can recover.
    if (source.captureFailed || !observed.size) return;
    await this.options.execution?.reconcileReceipts(({ sourceId, pluginId }) => {
      const observation = sourceId === source.id ? observed.get(pluginId) : undefined;
      return observation && this.sourceIsAdmitted(source) && this.candidateIsAdmitted(source, observation.key, observation.folder)
        ? observation.content : "unobserved";
    });
  }

  private async captureChildren(
    source: LocalSource, root: FolderTree, watched: Set<string>,
    observed: Map<string, PackageObservation>, failedCandidates: Set<string>,
  ): Promise<void> {
    const children = (await root.localEntries()).filter(({ kind }) => kind === "directory" || kind === "link");
    if (children.length > SOURCE_LIMIT) throw new Error("Too many local package folders; link an individual package");
    if (!children.length && !source.automatic) source.warning = "No extension builds, Agent Plugins or portable skills found";
    const present = new Set(children.map(({ name }) => name));
    for (const key of source.candidates.keys()) if (!present.has(key)) source.candidates.delete(key);
    for (const { name } of children) {
      let folder: FolderTree;
      try {
        folder = await this.open(source, join(source.path, name));
      } catch (error) {
        source.warning = message(error);
        source.candidates.delete(name);
        source.unavailableChildren.add(name);
        failedCandidates.add(name);
        continue;
      }
      source.unavailableChildren.delete(name);
      const pluginId = this.executionName(source, name, root, folder);
      const previous = source.candidates.get(name);
      if (previous && !sameRoot(previous.folder, folder)) source.candidates.delete(name);
      if (!this.recursiveWatch) this.watchDirectory(source, folder.root.path, watched);
      try {
        const content = await this.acceptCandidate(source, name, folder, await captureLocalCandidate(folder, source.kind), watched);
        observed.set(pluginId, { key: name, folder, content });
      } catch (error) {
        source.warning = message(error);
        failedCandidates.add(name);
      }
    }
  }

  private async acceptCandidate(source: LocalSource, key: string, folder: FolderTree, capture: Capture | null, watched: Set<string>, stillComplete?: () => Promise<void>): Promise<CapturedExecution | undefined> {
    if (!capture) {
      source.candidates.delete(key);
      return;
    }
    const files = capture.kind === "plugin" ? capture.record.installFiles() : capture.files;
    if (!this.recursiveWatch) {
      for (const file of files) this.watchDirectory(source, dirname(join(folder.root.path, file.path)), watched);
    }
    const bytes = files.reduce((size, { data }) => size + data.length, 0);
    const isBuild = capture.kind === "extension";
    const retained = [...this.sources.values()].reduce((size, item) =>
      size + [...item.candidates.values()].reduce((total, candidate) =>
        total + ((candidate.capture.kind === "extension") === isBuild ? candidate.bytes : 0), 0), 0);
    const prior = source.candidates.get(key);
    const replacedBytes = prior && (prior.capture.kind === "extension") === isBuild ? prior.bytes : 0;
    const limit = isBuild ? DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxTotalUncompressedBytes : CAPTURED_BYTES_LIMIT;
    if (retained - replacedBytes + bytes > limit) {
      throw new Error("Local content exceeds the combined capture limit; unlink a source and reload");
    }
    await this.options.checkFiles(files);
    await stillComplete?.();
    let content: CapturedExecution | undefined;
    if (capture.kind === "plugin") {
      const staged = stageAgentPluginRecord(capture.record);
      if (staged.minAppVersion && !appVersionSatisfiesMin(getAveAppVersion(), staged.minAppVersion)) {
        throw new Error(`Local package requires app version ${staged.minAppVersion}`);
      }
      content = staged.content;
      const diagnostics = [...capture.record.diagnostics, ...capture.record.ignoredManifestFields];
      source.warning = diagnostics[0] ? message(new Error(diagnostics[0].message)) : undefined;
    }
    source.candidates.set(key, { folder, capture, bytes });
    return content;
  }

  private executionName(source: LocalSource, key: string, root: FolderTree, folder: FolderTree): string {
    const originId = localId(`${source.id}\0${key}`);
    return localId([originId, localFolderRegistrationIdentity(root), localFolderRegistrationIdentity(folder), folder.root.path,
      source.registration?.workspace?.identity ?? ""].join("\0"));
  }

  private preparePublication(): Array<{ source: LocalSource; key: string; item: LocalExecutionCandidate }> {
    const candidates: Array<{ source: LocalSource; key: string; item: LocalExecutionCandidate }> = [];
    const plugins: InstalledAgentPlugin[] = [];
    const extensions: LocalExtensionText[] = [];
    const builds: LocalExtensionCandidate[] = [];
    const skills: LocalStandaloneSkill[] = [];
    for (const source of this.sources.values()) for (const [key, { folder, capture }] of source.candidates) {
      const root = source.root;
      if (!root) throw new Error("Captured local content has no source root");
      const origin: LocalContentOrigin = {
        id: localId(`${source.id}\0${key}`),
        label: capture.kind === "plugin" ? capture.record.descriptor().name
          : capture.kind === "extension" ? capture.name : basename(folder.root.path),
        refreshPolicy: this.checkPolicy,
        isCurrent: (workspace) => this.sources.get(source.id) === source
          && (!source.registration?.workspace || (projectRootEquals(workspace, source.registration.workspace.path)
            && !!source.workspaceRoot))
          && source.admitted === true && source.root !== undefined && sameRoot(source.root, root)
          && this.sourceIsAdmitted(source)
          && this.candidateIsAdmitted(source, key, folder),
      };
      const workspace = source.registration?.workspace;
      const executionSource = {
        sourceId: source.id, scope: workspace ? "project" as const : "profile" as const, workspace: workspace?.path,
        ...(workspace ? { project: Object.freeze({ id: workspace.identity, root: workspace.physicalPath }) } : {}),
        receiptScope: { child: key, physicalPath: folder.root.path },
        source: source.studioGuard ? "studio" as const : source.automatic ? "discovered" as const : "linked" as const,
        refreshPolicy: this.checkPolicy,
        isCurrent: (workspace: string | undefined) => origin.isCurrent(workspace)
          && (capture.kind !== "extension" || (!source.captureFailed && !source.failedCandidates?.has(key))),
      };
      if (capture.kind === "skill") {
        skills.push({ ...capture, localOrigin: origin });
      } else if (capture.kind === "extension") {
        extensions.push({ origin, version: capture.version, contributions: capture.contributions });
        builds.push({
          binding: createHash("sha256").update(this.executionName(source, key, root, folder)).digest("hex"),
          build: capture, path: folder.root.path, source: executionSource,
        });
      } else {
        const { plan, content } = stageAgentPluginRecord(capture.record);
        const plugin = { name: plan.name, version: plan.version, content, localOrigin: origin };
        plugins.push(plugin);
        candidates.push({ source, key, item: {
          ...plugin,
          name: this.executionName(source, key, root, folder),
          path: folder.root.path,
          source: executionSource,
        } });
      }
    }
    this.builds = builds;
    const publishSkills = this.options.skills.prepareLocalContent(plugins, skills, extensions);
    const publishAgents = this.options.agents.prepareInstalledAgentPlugins(plugins, true);
    const publishPrompts = this.options.prompts.prepareLocalContent(plugins, extensions);
    this.pending = () => {
      publishSkills();
      publishAgents();
      publishPrompts();
      this.options.onPublished();
    };
    return candidates;
  }

  private publishWhenIdle(): void {
    if (this.closed || this.options.activity.isBusy() || !this.pending) return;
    const publish = this.pending;
    this.pending = undefined;
    publish();
  }
}

function sameRoot(left: FolderTree, right: FolderTree): boolean {
  return left.root.path === right.root.path && left.root.dev === right.root.dev && left.root.ino === right.root.ino;
}
