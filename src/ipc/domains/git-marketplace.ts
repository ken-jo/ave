import { unreadSettingsPath, whenSettingsRead } from "../../data/settings-read-state.js";
import { hostExecutable } from "../../main/host-resources.js";
import { isSourcePin } from "../../marketplace/sources/source-tree.js";
import { pickNativeFiles } from "../../main/desktop-approval-presentation.js";
import { mainWindowForContents } from "../../main/app-state.js";
// Compose the marketplace lazily behind host-renderer-only IPC; no network work starts before a request.
import { app, BrowserWindow, ipcMain, powerMonitor, session, shell, type IpcMainInvokeEvent } from "electron";
import { randomBytes } from "node:crypto";
import { discardMarketplaceScratch } from "../../marketplace/content/removal.js";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createDesktopPower, desktopProxy, wireObject } from "../../boot/desktop-loopback.js";
import { isE2eMarketplaceSchedulerRun, isE2eTestRuntime } from "../../boot/dev-flags.js";
import { emitEvent as emitHostEvent } from "../../boot/types.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { t } from "../../i18n/index.js";
import { createMarketplaceLogger } from "../../marketplace/log.js";
import { getBootInstallNotice, getMarketplaceLifetime, setBootInstallNotice, takePendingGitMarketplaceLink } from "../../main/app-state.js";
import { isPortablePluginName } from "../../shared/portable-plugin-name.js";
import { queryDosDevice } from "../../main/windows-paths/path-kind-launcher.js";
import { marketplaceEvents, startMarketplaceBackground, whileRunning, type MarketplaceBackground } from "../../marketplace/app/background.js";
import { revocationRegistry } from "../../plugins/revocation/revocation-registry.js";
import type { RevocationFeed } from "../../marketplace/app/revocations.js";
import { contentInstallRecords, type ContentInstallerPort, type InstallerPorts, type PluginInstallerPort, type TokenStore } from "../../marketplace/app/ports.js";
import type { MarketplaceService } from "../../marketplace/app/service.js";
import { AppliedDefaults } from "../../marketplace/boot-installs/applied.js";
import { DEFAULT_INSTALLS } from "../../marketplace/boot-installs/default-installs.js";
import { loadInstallationId } from "../../marketplace/catalog/installation-id.js";
import { contentInventoryEstablished, contentLedgerOrigins, HOST_PACKAGE_RECORDS } from "../../marketplace/content/ledger.js";
import { isSettingsContentKey } from "../../shared/marketplace-content-key.js";
import { MarketplaceError, scrubMarketplaceErrorDetail, scrubMarketplaceStrings } from "../../marketplace/errors.js";
import { MarketplaceGit } from "../../marketplace/git/marketplace-git.js";
import { migrateLegacyContent } from "../../marketplace/migration/legacy-content.js";
import { clearKeptArtifacts, createArtifactCache, resolveKeepArtifacts } from "../../marketplace/resolve/artifact-cache.js";
import { installerGitRoot } from "../../shared/host-git-executable.js";
import { UPDATE_HISTORY_FILE, updateHistoryStore } from "../../marketplace/updates/history.js";
import { openMarketplaceNetworkGate } from "../../marketplace/net/host-network-gate.js";
import { createNodeFolderFs } from "../../marketplace/sources/folder-fs.js";
import { EMPTY_MARKETPLACE_POLICY, type MarketplacePolicy } from "../../marketplace/sources/policy.js";
import { isSourceWarning, type SourceWarning } from "../../marketplace/sources/warnings.js";
import { SourceRegistry } from "../../marketplace/sources/registry.js";
import { pluginRegistryOrigins, retainedCommitsFrom } from "../../marketplace/sources/retained.js";
import { SourceSyncer } from "../../marketplace/sources/sync.js";
import { withPluginInstallLock } from "../../plugins/install-lifecycle.js";
import { readPayloadFiles } from "../../plugins/contribution-approval-digest.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../../plugins/marketplace-artifact-limits.js";
import { PluginArtifactStore } from "../../plugins/plugin-artifact-store.js";
import { backgroundEffectSubject } from "../../plugins/plugin-background-effects.js";
import { resolveUpdateCheckEnabled } from "../../plugins/update-detector.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { scrubDiagnosticSecrets } from "../../shared/dlp.js";
import { errorMessage } from "../../shared/error-message.js";
import {
  isPackageKind,
  type CatalogQuery,
  type DirectMcpPreviewRequest,
  type GitMarketplaceResult,
  type InstallPlanRequest,
  type InstalledKeyView,
  type ComponentConsent,
  type ReviewedComponentConsent,
  type PackageKeyView,
  type SourceAddRequest,
  type FolderPickView,
  type SourcePreviewRequest,
  type UninstallRequest,
} from "../../shared/git-marketplace.js";
import { aveHome } from "../../shared/ave-home.js";
import { packageUpdateSkipKey, putSkippedPluginUpdate, readSkippedPluginUpdates } from "../../shared/skipped-plugin-updates.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import { attestNativeInput, securitySettingsGestures, type SecuritySettingsDecision } from "../security-settings-gesture.js";
import type { IpcDeps } from "../types.js";
import { createCoreCommands } from "../core-command.js";
import { announceExtensionChange } from "../extension-changes.js";
import { legacyContentSettings, type InstalledContentRuntime } from "./marketplace-content.js";
import { pluginLifecycleServices } from "./plugins.js";

const log = createMarketplaceLogger("git-marketplace");

export type GitMarketplacePort = Pick<
  MarketplaceService,
  | "listSources"
  | "previewSource"
  | "cancelSourcePreview"
  | "addSource"
  | "acknowledgeSource"
  | "revealFolder"
  | "removeSource"
  | "setEnabled"
  | "refresh"
  | "repairSource"
  | "acceptRewrite"
  | "setToken"
  | "deleteToken"
  | "catalog"
  | "detail"
  | "planInstall"
  | "planUpdate"
  | "executeInstall"
  | "uninstall"
  | "uninstallInstalled"
  | "getRetirementEntry"
  | "asOneOperation"
  | "previewDirectMcp"
  | "updates"
  | "discover"
  | "applyBootInstalls"
  | "enforceRevocations"
  | "takeRevocationNotice"
  | "updateCandidates"
  | "autoUpdateContext"
  | "applyUpdate"
  | "appliedState"
  | "callsInFlight"
  | "approveComponents"
  | "packageTransactionsIdle"
>;

function gitTokenSecretKey(host: string): string {
  return `marketplace.gitToken.${host}`;
}

function settingsTokenStore(deps: IpcDeps): TokenStore {
  const settings = deps.settingsService;
  return {
    get: (host) => settings.getSecret(gitTokenSecretKey(host)),
    has: async (host) => (await settings.getSecret(gitTokenSecretKey(host))) !== null,
    set: (host, token) => settings.setSecret(gitTokenSecretKey(host), token),
    delete: (host) => settings.deleteSecret(gitTokenSecretKey(host)),
  };
}

// After shutdown, a landed install retains files but cannot publish events or refresh the plugin bridge.
export function pluginInstaller(deps: IpcDeps, gated: ReturnType<typeof whileRunning>): PluginInstallerPort {
  const { pluginMarketplace, pluginRuntime } = deps;
  const lifecycle = pluginLifecycleServices(deps);
  const bundles = () => {
    if (!deps.pluginBundleLifecycle) throw new Error("the plugin bundle lifecycle is not wired");
    return deps.pluginBundleLifecycle;
  };
  return {
    list: async () => (await pluginMarketplace.listInstalledPackages()).map((row) => ({ kind: "plugin" as const, ...row })),
    installedAuthority: (name) => pluginMarketplace.getInstalledAuthority(name),
    baseline: (name) => pluginMarketplace.getInstalledConsentBaseline(name),
    stagedFiles: (staged) => pluginMarketplace.stagedPayloadFiles(staged),
    componentApprovals: (name) => bundles().componentApprovals(name).map((item) => ({
      field: `${item.kind}:${item.localId}`,
      approvalDigest: item.approvalDigest,
      approved: item.approved,
      recordDigest: item.recordDigest,
    })),
    running: (name) => bundles().getActive(name) !== undefined,
    switchedOff: (name) => !deps.pluginRuntime.isPluginEnabled(name),
    pendingStart: (name) => deps.pluginRuntime.pendingPluginStart(name),
    backgroundWork: async (name, staged) => {
      const store = deps.pluginBackgroundEffects;
      const subject = await store?.currentSubject(name);
      return store && subject ? { work: subject.work, allowed: store.isApproved({ ...subject, ...staged }) } : null;
    },
    install: async (plan, options) => {
      const pluginId = plan.name;
      if (pluginRuntime.resolvePluginInstallIdIfKnown(pluginRuntime.resolvePluginId(pluginId)) === null) {
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", `plugin ${pluginId} is configured statically and cannot be replaced from a marketplace`);
      }
      pluginRuntime.cancelPendingRestart(pluginId);
      return withPluginInstallLock(pluginId, async () => {
        await lifecycle.ensureInstallStateReady(pluginId);
        const consents = (options.componentConsents ?? []).map((consent) => ({ kind: consent.component, localId: consent.localId, approvalDigest: consent.approvalDigest }));
        const { backgroundConsent } = options;
        const installPackage = () => pluginMarketplace.installGitPlugin(plan, {
          stage: options.stage,
          switchSource: options.switchSource,
          ...(options.reviewedAppVersion ? { reviewedAppVersion: options.reviewedAppVersion } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.assertConsent ? { assertConsent: options.assertConsent } : {}),
          ...(options.unattended ? { unattended: true } : {}),
          ...(options.requiredByPolicy ? { requiredByPolicy: true } : {}),
          ...(options.reviewedDependencies ? { reviewedDependencies: options.reviewedDependencies } : {}),
          activatePreparedArtifact: (prepared) => pluginRuntime.activatePreparedArtifact<string>({
            ...prepared,
            afterSwitchedOffCommit: () => deps.pluginBackgroundEffects?.moveTo(backgroundEffectSubject(prepared.manifest, prepared.registryEntry, true)),
          }),
        });
        const install = () => backgroundConsent !== undefined && deps.pluginBackgroundEffects
          ? deps.pluginBackgroundEffects.withInstallConsent(pluginId, backgroundConsent, installPackage)
          : installPackage();
        const result = consents.length > 0 ? await bundles().withComponentConsents(pluginId, consents, install) : await install();
        if (!pluginRuntime.listPluginIds().includes(result.pluginId) && pluginRuntime.isPluginEnabled(result.pluginId)) {
          throw new Error(`atomic git install committed without active runtime: ${result.pluginId}`);
        }
        gated(() => {
          emitHostEvent("plugin.installed", { pluginId: result.pluginId, source: "marketplace" });
        })();
        return { action: result.action, staged: result.staged };
      });
    },
    retire: async (name, retain) => {
      await lifecycle.retirement.writeIfAbsent(name, await lifecycle.retirement.capture(name, retain));
    },
    uninstall: async (name, retain) => {
      await lifecycle.uninstall(name, retain);
    },
  };
}

function contentInstaller(content: () => Promise<InstalledContentRuntime | null>, policy: () => MarketplacePolicy): ContentInstallerPort {
  const runtime = async () => {
    const loaded = await content();
    if (!loaded) throw new Error("installed content could not be loaded; see the log");
    return loaded;
  };
  return {
    list: async () => contentInstallRecords((await runtime()).store),
    selected: async () => (await runtime()).store.list(),
    baseline: async (kind, name, descriptor) => {
      if (kind === "plugin" || kind === "mcp") throw new Error(`${kind} ${name} is not a content package`);
      return (await runtime()).store.installedConsent(kind, name, (entry) =>
        descriptor({ sourceId: entry.origin.sourceId, commit: entry.origin.commit, packagePath: entry.origin.packagePath, version: entry.version }));
    },
    installedFiles: async (kind, name) => {
      if (kind === "plugin" || kind === "mcp") throw new Error(`${kind} ${name} is not a content package`);
      const { loaded } = await (await runtime()).store.load();
      const found = loaded.find((item) => item.entry.kind === kind && item.entry.name === name);
      if (found?.content.kind === "agent-plugin" && found.content.references) return [...found.content.files];
      return found ? readPayloadFiles(found.dir) : null;
    },
    installId: async (kind, name) => {
      if (kind === "plugin" || kind === "mcp") throw new Error(`${kind} ${name} is not a content package`);
      return (await runtime()).store.list().find((entry) => entry.kind === kind && entry.name === name)?.origin.installId ?? null;
    },
    componentApprovals: async (name) => {
      const approvals = await (await runtime()).componentApprovals(name);
      return [
        ...approvals.mcpServers.map((item) => ({ field: `mcpServer:${item.name}`, approvalDigest: item.approvalDigest, approved: item.approved, recordDigest: item.recordDigest })),
        ...approvals.hooks.map((item) => ({ field: `hook:${item.index}`, approvalDigest: item.approvalDigest, approved: item.approved, recordDigest: item.recordDigest })),
      ];
    },
    callsInFlight: async (name) => (await runtime()).callsInFlight(name),
    approveComponents: async (name, installId, consents) => {
      const loaded = await runtime();
      await loaded.store.approveComponents(name, installId, consents);
    },
    installedComponents: async (name) => {
      const { loaded } = await (await runtime()).store.load();
      const content = loaded.find((item) => item.entry.kind === "agent-plugin" && item.entry.name === name)?.content;
      if (content?.kind !== "agent-plugin") throw new Error(`installed agent-plugin ${name} has no verified components`);
      return content.components;
    },
    install: async (staged, options) => {
      const loaded = await runtime();
      const { action } = await loaded.store.install(staged, options);
      await loaded.reload();
      return { action };
    },
    uninstall: async (kind, name, options) => {
      if (kind === "plugin" || kind === "mcp") throw new Error(`${kind} ${name} is not a content package`);
      const loaded = await runtime();
      const installed = options?.removeData && kind === "agent-plugin" ? (await loaded.store.load()).loaded : [];
      const content = installed.find((item) => item.entry.kind === "agent-plugin" && item.entry.name === name)?.content;
      await loaded.store.uninstall(kind, name, policy(), options?.expectedSelection, options?.validateRemoval);
      await loaded.reload();
      if (options?.removeData && kind === "agent-plugin" && content && loaded.store.hasCurrentInventory()) {
        await loaded.removeAgentPluginData(name, content?.kind === "agent-plugin" ? Object.keys(content.components.mcpServers) : []);
      }
    },
  };
}

function keptArtifactsDir(home: string): string {
  return join(home, "packages", "artifacts");
}

function dropKeptArtifactsIfOff(deps: IpcDeps, home: string): void {
  if (resolveKeepArtifacts(deps.settingsService.get("marketplace").offlineCacheEnabled)) return;
  void clearKeptArtifacts(keptArtifactsDir(home)).catch((error: unknown) => log.warn({ err: errorMessage(error) }, "kept artifacts could not be removed"));
}

// Revocation updates reload installed content and refresh the catalog; plugins recheck on their next load.
export function revocationSink(
  content: () => Promise<InstalledContentRuntime | null>,
  catalogChanged: () => void,
): { apply(feed: RevocationFeed): Promise<void> } {
  return {
    apply: async (feed) => {
      for (const item of feed.unreadable) log.error({ sourceId: item.sourceId, err: item.message }, "revocations: a source snapshot could not be read; its revocations wait for the next sync");
      if (!revocationRegistry.replace(feed.rules)) return;
      await (await content())?.reload();
      catalogChanged();
    },
  };
}

async function createGitMarketplaceService(
  deps: IpcDeps,
  content: () => Promise<InstalledContentRuntime | null>,
  home: string,
  shutdown: AbortSignal,
  onCatalogChanged: () => void,
): Promise<{ service: MarketplaceService; close: () => Promise<void> }> {
  if (!deps.pluginPaths) throw new Error("plugin paths are not wired");
  const pluginPaths = deps.pluginPaths;
  const root = join(home, "marketplaces");
  const workRoot = join(root, ".work");
  // Process-owned previews and scratch exports expire with their creator.
  await discardMarketplaceScratch(join(root, ".previews"));
  await discardMarketplaceScratch(workRoot);
  await mkdir(workRoot, { recursive: true });
  dropKeptArtifactsIfOff(deps, home);
  const resolveProxy = desktopProxy((url) => session.defaultSession.resolveProxy(url));
  const { gate, policy } = await openMarketplaceNetworkGate(resolveProxy);
  const tokens = settingsTokenStore(deps);
  // Dialog credentials authorize only that preview's prompts.
  const previewTokens = new Map<string, string>();
  const git = new MarketplaceGit({
    envRoot: join(root, ".git-env"),
    installerRoot: installerGitRoot(app.isPackaged),
    getToken: async (host, sourceId) => previewTokens.get(sourceId) ?? await tokens.get(host),
    resolveProxy,
  });
  const packagesRoot = join(home, "packages");
  const { MarketplaceService } = await import("../../marketplace/app/service.js");
  const { McpInstaller, mcpInstallOrigins } = await import("../../marketplace/app/mcp-installer.js");
  const mcpRecordsPath = join(packagesRoot, HOST_PACKAGE_RECORDS.mcpInstalls);
  const retainedCommits = retainedCommitsFrom([
      pluginRegistryOrigins(pluginPaths.registryPath),
      mcpInstallOrigins(mcpRecordsPath),
      contentLedgerOrigins(
        join(packagesRoot, "ledger.json"), () => deps.settingsService.getSavedMarketplaceContentSelection(), "retained",
        deps.settingsService, () => deps.mcpManager.hasRetainedAgentPluginOAuth(),
      ),
  ]);
  const registry = await SourceRegistry.open({ root, policy, retainedCommits });
  // Route folder access through the filesystem interface; classify Windows drives through native/windows-path-kind.
  const folders = {
    fs: createNodeFolderFs({ platform: process.platform, queryDosDevice }),
    platform: process.platform,
    limits: { maxFiles: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxEntryCount, maxBytes: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxTotalUncompressedBytes },
  };

  const events = marketplaceEvents(shutdown, {
    syncProgress: (progress) => announce(deps, "syncProgress", progress),
    installProgress: (progress) => announce(deps, "installProgress", progress),
    catalogChanged: () => {
      announceExtensionChange(deps, { change: "catalog" });
      onCatalogChanged();
    },
  });

  const artifacts = new PluginArtifactStore({
    installRoot: join(home, "mcp"),
    cacheRoot: join(home, "mcp", ".cache"),
    artifactLimits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS,
  });
  const installers: InstallerPorts = {
    plugin: pluginInstaller(deps, whileRunning(shutdown)),
    content: contentInstaller(content, () => (policy.load.ok ? policy.load.policy : EMPTY_MARKETPLACE_POLICY)),
    mcp: new McpInstaller({
      recordsPath: mcpRecordsPath,
      dataRoot: join(home, "mcp-data"),
      files: artifacts,
      manager: deps.mcpManager,
      nodePath: hostExecutable(),
    }),
  };
  const syncer = new SourceSyncer({
    registry,
    gate,
    runner: git.commands,
    root,
    retainedCommits,
    contentInventoryEstablished: () => contentInventoryEstablished(join(packagesRoot, "ledger.json")),
    onCatalogChanged: events.onCatalogChanged,
    folders,
  });
  const { id: installationId } = await loadInstallationId(join(home, "installation-id"));
  const service = new MarketplaceService({
    registry,
    syncer,
    git: { commands: git.commands, credentialHelperFor: (host) => git.credentialHelperFor(host), preflight: (remote) => git.preflight(remote) },
    gate,
    root,
    workRoot,
    policy,
    tokens,
    previewTokens,
    versionContext: () => ({
      appVersion: getAveAppVersion(),
      platform: process.platform,
      canaryOptIn: deps.settingsService.get("marketplace").canaryOptIn ?? false,
      installationId,
    }),
    installers,
    ladder: {
      zip: artifacts,
      limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS,
      artifacts: createArtifactCache({
        dir: keptArtifactsDir(home),
        enabled: () => resolveKeepArtifacts(deps.settingsService.get("marketplace").offlineCacheEnabled),
        maxFileBytes: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS.maxCompressedBytes,
        log,
      }),
    },
    mcpLimits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS,
    folders: { ...folders, home: homedir() },
    onSyncProgress: events.onSyncProgress,
    onCatalogChanged: events.onCatalogChanged,
    onInstallProgress: events.onInstallProgress,
    // Defer sign-in pruning until no package transaction holds a generation.
    onPackageTransactionsIdle: () => deps.mcpManager.packageTransactionsSettled(),
    log: { warn: (message) => log.warn(message) },
    legacyMigration: {
      markerPath: join(packagesRoot, HOST_PACKAGE_RECORDS.legacyMigration),

      content: (ports) => migrateLegacyContent({ ...ports, ...legacyContentSettings(deps), log: { warn: (message) => log.warn(message) } }),
    },
    revocations: revocationSink(content, events.onCatalogChanged),
  });
  return {
    service,
    close: async () => {
      try {
        await service.close();
      } finally {
        await git.close();
      }
    },
  };
}

class InvalidRequest extends Error {}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InvalidRequest(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string, max = 4096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new InvalidRequest(`${what} must be a non-empty string`);
  return value;
}

function optionalText(value: unknown, what: string, max = 4096): string | undefined {
  return value === undefined ? undefined : text(value, what, max);
}

function optionalFlag(value: unknown, what: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new InvalidRequest(`${what} must be a boolean`);
  return value;
}

const SHA256 = /^[a-f0-9]{64}$/u;

function componentConsents(value: unknown): readonly ComponentConsent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) throw new InvalidRequest("component consents must be an array of at most 64 entries");
  const names = new Set<string>();
  return value.map((item: unknown): ComponentConsent => {
    const consent = record(item, "a component consent");
    if (consent.kind === "extension") {
      if (Object.keys(consent).some((key) => !["kind", "component", "localId", "approvalDigest"].includes(key))
        || (consent.component !== "hook" && consent.component !== "mcpServer")) throw new InvalidRequest("extension consent has an invalid component or field");
      const localId = text(consent.localId, "component local id", 128);
      const approvalDigest = consent.approvalDigest === null ? null : text(consent.approvalDigest, "approval digest", 64);
      const key = `extension:${consent.component}:${localId}`;
      if ((approvalDigest !== null && !SHA256.test(approvalDigest)) || names.has(key)) throw new InvalidRequest("extension consent has an invalid digest or repeated component");
      names.add(key);
      return { kind: "extension", component: consent.component, localId, approvalDigest };
    }
    if (consent.kind === "hook") {
      if (Object.keys(consent).some((key) => !["kind", "index", "digest"].includes(key))
        || !Number.isInteger(consent.index) || (consent.index as number) < 0) throw new InvalidRequest("hook consent has an invalid index or field");
      const digest = text(consent.digest, "hook digest", 64);
      const key = `hook:${consent.index}`;
      if (!/^[a-f0-9]{64}$/u.test(digest) || names.has(key)) throw new InvalidRequest("hook consent has an invalid digest or repeated index");
      names.add(key);
      return { kind: "hook", index: consent.index as number, digest };
    }
    if (Object.keys(consent).some((key) => key !== "name" && key !== "digest")) throw new InvalidRequest("MCP server consent has an unknown field");
    const name = text(consent.name, "MCP server name", 128);
    const digest = text(consent.digest, "MCP server digest", 64);
    if (!/^[a-f0-9]{64}$/u.test(digest) || names.has(`mcp:${name}`)) throw new InvalidRequest("MCP server consent has an invalid digest or repeated name");
    names.add(`mcp:${name}`);
    return { name, digest };
  });
}

function reviewedConsents(value: unknown): readonly ReviewedComponentConsent[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw new InvalidRequest("consents must be an array of 1 to 64 entries");
  const names = new Set<string>();
  return value.map((item: unknown): ReviewedComponentConsent => {
    const consent = record(item, "a component consent");
    const approvalDigest = consent.approvalDigest === null ? null : text(consent.approvalDigest, "approval digest", 64);
    if (approvalDigest !== null && !SHA256.test(approvalDigest)) throw new InvalidRequest("approval digest is not a sha256");
    const { approvalDigest: _shown, ...rest } = consent;
    const [parsed] = componentConsents([rest]);
    if (!parsed || ("kind" in parsed && parsed.kind === "extension")) throw new InvalidRequest("components:approve takes agent plugin components");
    const key = "kind" in parsed ? `hook:${parsed.index}` : `mcp:${parsed.name}`;
    if (names.has(key)) throw new InvalidRequest("a component is named twice");
    names.add(key);
    return { ...parsed, approvalDigest };
  });
}

function packageName(value: unknown, kind: PackageKeyView["kind"]): string {
  const name = text(value, "name", 64);
  if (kind === "agent-plugin" && !isPortablePluginName(name)) throw new InvalidRequest("invalid agent plugin package name");
  return name;
}

function packageKey(value: unknown): PackageKeyView {
  const key = record(value, "the package key");
  if (!isPackageKind(key.kind)) throw new InvalidRequest("kind is not a package kind");
  return { sourceId: text(key.sourceId, "sourceId", 64), kind: key.kind, name: packageName(key.name, key.kind) };
}

function installedKey(value: unknown): InstalledKeyView {
  const key = record(value, "the package key");
  if (!isPackageKind(key.kind)) throw new InvalidRequest("kind is not a package kind");
  const sourceId = key.sourceId === null ? null : text(key.sourceId, "sourceId", 64);
  const name = process.platform === "win32" && sourceId === null && typeof key.name === "string"
    && isSettingsContentKey(`${key.kind}:${key.name}`) ? key.name : packageName(key.name, key.kind);
  return { sourceId, kind: key.kind, name };
}

function warnings(value: unknown, what: string): SourceWarning[] {
  if (!Array.isArray(value) || value.length > 16 || !value.every(isSourceWarning) || new Set(value).size !== value.length) {
    throw new InvalidRequest(`${what} must list known confirmations, each once`);
  }
  return value as SourceWarning[];
}

const FOLDER_PICK_TTL_MS = 15 * 60_000;

// Keep selected paths in main behind expiring opaque picks; redacted display text must never become an address.
class FolderPicks {
  private held: { pick: string; path: string; at: number } | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  hold(path: string): FolderPickView {
    const pick = `pick-${randomBytes(16).toString("hex")}`;
    this.held = { pick, path, at: this.now() };
    return { pick, display: scrubMarketplaceStrings(path) };
  }

  /** The folder a preview request names, while it is held. */
  find(request: unknown): string | undefined {
    const held = this.held;
    const pick = typeof request === "object" && request !== null && "pick" in request ? request.pick : undefined;
    return held !== null && held.pick === pick && this.now() - held.at < FOLDER_PICK_TTL_MS ? held.path : undefined;
  }

  drop(): void {
    this.held = null;
  }
}

function previewRequest(value: unknown, folder: unknown): SourcePreviewRequest {
  const request = record(value, "the preview request");
  if (request.pick !== undefined) {
    if (request.input !== undefined || request.ref !== undefined || request.subdir !== undefined || request.token !== undefined || request.auth !== "none") {
      throw new InvalidRequest("a chosen folder is previewed by its pick alone, with no address, branch, package folder or sign-in");
    }
    const acknowledge = request.acknowledge === undefined ? undefined : warnings(request.acknowledge, "acknowledge");
    text(request.pick, "pick", 64);
    if (typeof folder !== "string") {
      throw new MarketplaceError("SOURCE_URL_REJECTED", "the chosen folder is no longer held; choose it again", { detail: { reason: "folder-pick-unknown" } });
    }
    return { input: folder, auth: "none", ...(acknowledge && acknowledge.length > 0 ? { acknowledge } : {}) };
  }
  if (request.auth !== "none" && request.auth !== "token" && request.auth !== "ssh") throw new InvalidRequest("auth must be none, token or ssh");
  const ref = optionalText(request.ref, "ref", 256);
  const subdir = optionalText(request.subdir, "subdir", 1024);
  const token = optionalText(request.token, "token", 4096);
  const acknowledge = request.acknowledge === undefined ? undefined : warnings(request.acknowledge, "acknowledge");
  return {
    input: text(request.input, "input", 2048),
    auth: request.auth,
    ...(ref ? { ref } : {}),
    ...(subdir ? { subdir } : {}),
    ...(token ? { token } : {}),
    ...(acknowledge && acknowledge.length > 0 ? { acknowledge } : {}),
  };
}

function addRequest(value: unknown): SourceAddRequest {
  const request = record(value, "the add request");
  const id = optionalText(request.id, "id", 64);
  const label = optionalText(request.label, "label", 100);
  return { previewId: text(request.previewId, "previewId", 64), ...(id ? { id } : {}), ...(label ? { label } : {}) };
}

function catalogQuery(value: unknown): CatalogQuery {
  const query = value === undefined ? {} : record(value, "the catalog query");
  if (query.kind !== undefined && !isPackageKind(query.kind)) throw new InvalidRequest("kind is not a package kind");
  const sourceId = optionalText(query.sourceId, "sourceId", 64);
  const installedOnly = optionalFlag(query.installedOnly, "installedOnly");
  const search = query.query === undefined || query.query === "" ? undefined : text(query.query, "query", 200);
  return {
    ...(query.kind !== undefined ? { kind: query.kind } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(search ? { query: search } : {}),
    ...(installedOnly !== undefined ? { installedOnly } : {}),
  };
}

function planRequest(value: unknown): InstallPlanRequest {
  const key = packageKey(value);
  const request = record(value, "the plan request");
  const version = optionalText(request.version, "version", 256);
  const switchSource = optionalFlag(request.switchSource, "switchSource");
  const snapshotCommit = optionalText(request.snapshotCommit, "snapshotCommit", 70);
  if (snapshotCommit && !isSourcePin(snapshotCommit)) {
    throw new InvalidRequest("Invalid snapshot revision");
  }
  return { ...key, ...(snapshotCommit ? { snapshotCommit } : {}), ...(version ? { version } : {}), ...(switchSource !== undefined ? { switchSource } : {}) };
}

function uninstallRequest(value: unknown): UninstallRequest {
  const key = installedKey(value);
  const removeData = optionalFlag(record(value, "the uninstall request").removeData, "removeData");
  return { ...key, ...(removeData !== undefined ? { removeData } : {}) };
}

function directMcpRequest(value: unknown): DirectMcpPreviewRequest {
  const request = record(value, "the server.json request");
  const select = request.select === undefined ? undefined : record(request.select, "select");
  const index = (raw: unknown, what: string): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 1000) throw new InvalidRequest(`${what} must be an index`);
    return raw;
  };
  const pkg = index(select?.package, "select.package");
  const remote = index(select?.remote, "select.remote");
  return {
    serverJson: text(request.serverJson, "serverJson", 256 * 1024),
    ...(select ? { select: { ...(pkg !== undefined ? { package: pkg } : {}), ...(remote !== undefined ? { remote } : {}) } } : {}),
  };
}

const UNAUTHORIZED: GitMarketplaceResult<never> = Object.freeze({ ok: false, code: "unauthorized-frame", message: "unauthorized-frame" });

// The apply queue shares the main conversation's activity coordinator with every surface.
function conversationActivity(deps: IpcDeps): { isBusy(): boolean; onIdle(listener: () => void): () => void } {
  const runtime = deps.conversationSurfaceRuntime;
  if (!runtime) throw new Error("the conversation surface runtime is not wired; the apply queue has no idle gate");
  return runtime.activity;
}

async function skipVersion(deps: IpcDeps, key: { kind: string; name: string }, version: string): Promise<void> {
  const skipped = readSkippedPluginUpdates(deps.settingsService.get("marketplace").skippedPluginUpdates);
  putSkippedPluginUpdate(skipped, packageUpdateSkipKey(key), version);
  await deps.settingsService.patch({ marketplace: { skippedPluginUpdates: skipped } });
}

// Scrub every payload string before marketplace data leaves the core.
function announce(deps: IpcDeps, change: "syncProgress" | "installProgress" | "updates" | "updateStatus" | "bootInstalls" | "bootstrap", payload: object): void {
  announceExtensionChange(deps, { change, payload: wireObject(scrubMarketplaceStrings(payload)) });
}

export interface GitMarketplaceRegistration {
  getService(): Promise<GitMarketplacePort>;
  // Start after desktop hydration; started settles after boot, apply check, and initial update list.
  // Isolated tests skip official sources unless they supply their own scheduler sources.
  startBackground(): Promise<void>;
  settingsChanged(): void;
  packageTransactionsIdle(): boolean;
}

export function registerGitMarketplaceHandlers(
  deps: IpcDeps,
  content: () => Promise<InstalledContentRuntime | null>,
  create?: () => Promise<{ service: GitMarketplacePort; close: () => Promise<void> }>,
  onBuilt?: (close: () => Promise<void>) => Promise<void>,
  home: string = aveHome(),
  shutdown: AbortController = getMarketplaceLifetime(),
): GitMarketplaceRegistration {
  let background: MarketplaceBackground | null = null;
  // Close the event boundary and stop the scheduler together at shutdown.
  const gated = whileRunning(shutdown.signal);
  shutdown.signal.addEventListener("abort", () => background?.stop(), { once: true });
  const build = create ?? (() => createGitMarketplaceService(deps, content, home, shutdown.signal, () => void background?.recheck()));
  let ready: Promise<{ service: GitMarketplacePort; close: () => Promise<void> }> | null = null;
  let current: GitMarketplacePort | null = null;
  // Register cleanup before lazy construction so ordered shutdown can join an in-flight build.
  const shutdownWired = import("../../main/app-shutdown.js").then(({ registerShutdownHook, registerMarketplaceShutdown }) => {
    registerShutdownHook("git-marketplace-events", () => shutdown.abort());
    if (onBuilt === undefined) {
      registerMarketplaceShutdown(async () => {
        shutdown.abort();
        const built = await ready?.catch(() => undefined);
        await built?.close();
      });
    }
  });
  void shutdownWired.catch((error: unknown) => log.warn({ err: errorMessage(error) }, "marketplace shutdown hook failed"));
  const loaded = async () => {
    if (onBuilt === undefined) {
      await shutdownWired;
      shutdown.signal.throwIfAborted();
    }
    ready ??= Promise.resolve().then(async () => {
      const built = await build();
      // Read install state immediately; onBuilt may already hold its package lock.
      current = built.service;
      try {
        await onBuilt?.(built.close);
      } catch (error) {
        current = null;
        // Close unreachable services so they cannot leak before a later rebuild.
        await built.close().catch((closeError: unknown) => log.warn({ err: errorMessage(closeError) }, "git marketplace close after a failed start failed"));
        throw error;
      }
      return built;
    }).catch((error: unknown) => {
      // Retry construction on the next request after transient directory or read failures.
      ready = null;
      throw error;
    });
    const built = await ready;
    if (onBuilt === undefined) shutdown.signal.throwIfAborted();
    return built;
  };

  const failure = <T>(channel: string, error: unknown): GitMarketplaceResult<T> => {
    // Failure details may quote credentials or addresses; scrub before renderer or clipboard delivery.
    if (error instanceof MarketplaceError) return { ok: false, code: error.code, message: scrubDiagnosticSecrets(error.message), ...(error.detail ? { detail: scrubMarketplaceErrorDetail(error.code, error.detail) } : {}) };
    if (error instanceof InvalidRequest) return { ok: false, code: "invalid-request", message: scrubDiagnosticSecrets(error.message) };
    const message = scrubDiagnosticSecrets(errorMessage(error));
    log.error({ err: message, channel }, "git marketplace request failed");
    return { ok: false, code: "unavailable", message };
  };

  const { command } = createCoreCommands();
  /** The core's part: the service, the request's shape and a scrubbed answer. An argument left out stays left out. */
  const answer = async <T>(channel: string, run: () => T | Promise<T>, scrub: (value: T) => T = scrubMarketplaceStrings): Promise<GitMarketplaceResult<T>> => {
    try {
      // Scrub all answer strings, including paths, addresses, labels, and names.
      return { ok: true, value: scrub(await run()) };
    } catch (error) {
      return failure<T>(channel, error);
    }
  };
  const serviceRequest = <T>(channel: string, run: (service: GitMarketplacePort, args: unknown[]) => T | Promise<T>, scrub?: (value: T) => T) =>
    command(channel, (args: Record<number, unknown>) => answer(channel, async () => run((await loaded()).service, Object.assign([], args)), scrub));
  const admit = <T>(channel: string, reply: (...args: unknown[]) => GitMarketplaceResult<T> | Promise<GitMarketplaceResult<T>>) => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) =>
      admitHostRendererSender(event, channel) ? reply(...args) : UNAUTHORIZED);
  };
  const handle = <T>(channel: string, run: (service: GitMarketplacePort, args: unknown[]) => T | Promise<T>) => {
    const send = serviceRequest(channel, run);
    admit(channel, (...args) => send({ ...args }));
  };

  const channels = CHANNELS.gitMarketplace;
  handle(channels.sourcesList, (service) => service.listSources());
  const picks = new FolderPicks();
  const previewSource = serviceRequest(channels.sourcesPreview, (service, [request, folder]) => service.previewSource(previewRequest(request, folder)));
  admit(channels.sourcesPreview, (request) => previewSource({ 0: request, 1: picks.find(request) }));
  handle(channels.sourcesCancelPreview, (service, [previewId]) => {
    service.cancelSourcePreview(text(previewId, "previewId", 64));
    return null;
  });
  const addSource = serviceRequest(channels.sourcesAdd, (service, [request]) => service.addSource(addRequest(request)));
  admit(channels.sourcesAdd, async (request) => {
    const added = await addSource({ 0: request });
    if (added.ok) picks.drop();
    return added;
  });
  handle(channels.sourcesAcknowledge, (service, [id, list]) => {
    const confirmed = warnings(list, "warnings");
    if (confirmed.length === 0) throw new InvalidRequest("warnings must name at least one confirmation");
    return service.acknowledgeSource(text(id, "id", 64), confirmed);
  });
  // Reveal accepts only a folder-source id, never a renderer path.
  const folderOf = serviceRequest(channels.sourcesReveal, async (service, [id]) => {
    const path = await service.revealFolder(text(id, "id", 64));
    if (path === null) throw new InvalidRequest("only a folder source has a folder to show");
    return path;
  }, (path) => path);
  admit(channels.sourcesReveal, async (id) => {
    const folder = await folderOf({ 0: id });
    if (!folder.ok) return folder;
    // Call the shell immediately after classification; path remapping remains the reveal-boundary residual in design §7.7.
    shell.showItemInFolder(folder.value);
    return { ok: true, value: null };
  });
  handle(channels.sourcesRemove, (service, [id]) => service.removeSource(text(id, "id", 64)));
  handle(channels.sourcesSetEnabled, (service, [id, enabled]) => {
    if (typeof enabled !== "boolean") throw new InvalidRequest("enabled must be a boolean");
    return service.setEnabled(text(id, "id", 64), enabled);
  });
  handle(channels.sourcesRefresh, (service, [id, intent]) => {
    if (intent === undefined) return service.refresh(id === undefined ? undefined : text(id, "id", 64));
    if (intent !== "repair") throw new InvalidRequest("intent must be repair");
    return service.repairSource(text(id, "id", 64));
  });
  handle(channels.sourcesAcceptRewrite, (service, [id, commit]) => service.acceptRewrite(text(id, "id", 64), text(commit, "commit", 40)));
  handle(channels.sourcesSetToken, (service, [host, token]) => service.setToken(text(host, "host", 255), text(token, "token")));
  handle(channels.sourcesDeleteToken, (service, [host]) => service.deleteToken(text(host, "host", 255)));
  handle(channels.catalogList, (service, [query]) => service.catalog(catalogQuery(query)));
  handle(channels.packageDetail, (service, [key]) => service.detail(packageKey(key)));
  handle(channels.installPlan, (service, [request]) => service.planInstall(planRequest(request)));
  handle(channels.updatePlan, (service, [key]) => service.planUpdate(packageKey(key)));
  const executeInstall = serviceRequest(channels.installExecute, async (service, [planId, consents, shownBackgroundWork, gesture]) => {
    const operation = { channel: channels.installExecute, payload: { planId, consents, shownBackgroundWork } };
    const decision = gesture as SecuritySettingsDecision | undefined;
    // Spent once, here, as the execution starts; from then on it belongs to this execution.
    const pressed = decision !== undefined && !(securitySettingsGestures.redeemSurface(decision, operation) instanceof Error)
      && securitySettingsGestures.stands(decision, operation);
    if (shownBackgroundWork !== undefined && !(typeof shownBackgroundWork === "string" && SHA256.test(shownBackgroundWork))) {
      throw new InvalidRequest("the shown background work is not a sha256");
    }
    const result = await service.executeInstall(text(planId, "planId", 64), componentConsents(consents), true, shownBackgroundWork, pressed);
    // Skip the version left by manual rollback so the next apply check cannot undo it.
    if (result.action.action === "replace" && result.action.direction === "downgrade" && result.action.from !== null) {
      await skipVersion(deps, result.key, result.action.from);
      void background?.settingsChanged().catch((error: unknown) => log.warn({ err: errorMessage(error) }, "marketplace settings recheck failed"));
    }
    return result;
  });
  ipcMain.handle(channels.installExecute, (event: IpcMainInvokeEvent, planId?: unknown, consents?: unknown, shownBackgroundWork?: unknown, intent?: unknown) => {
    if (!admitHostRendererSender(event, channels.installExecute)) return UNAUTHORIZED;
    const operation = { channel: channels.installExecute, payload: { planId, consents, shownBackgroundWork } };
    const gesture = event.senderFrame === event.sender.mainFrame ? attestNativeInput(event.sender, intent, operation) : undefined;
    return executeInstall({ 0: planId, 1: consents, 2: shownBackgroundWork, 3: gesture });
  });
  handle(channels.uninstall, (service, [request]) => service.uninstall(uninstallRequest(request)));
  handle(channels.directPreview, (service, [request]) => service.previewDirectMcp(directMcpRequest(request)));

  const handleHeld = <T>(channel: string, run: () => T) => admit(channel, () => ({ ok: true, value: scrubMarketplaceStrings(run()) }));
  handleHeld(channels.deepLinkTake, takePendingGitMarketplaceLink);

  // Keep native folder picks in main; the renderer receives only scrubbed labels and opaque picks.
  ipcMain.handle(channels.sourcesPickFolder, async (event: IpcMainInvokeEvent): Promise<GitMarketplaceResult<FolderPickView | null>> => {
    if (!admitHostRendererSender(event, channels.sourcesPickFolder)) return UNAUTHORIZED;
    try {
      const options = { title: t("mainDialog.marketplacePickFolderTitle"), properties: ["openDirectory" as const, "dontAddToRecent" as const] };
      const parent = (mainWindowForContents(event.sender) ?? BrowserWindow.fromWebContents(event.sender));
      const picked = parent ? await pickNativeFiles(parent, options) : await pickNativeFiles(options);
      const path = picked.filePaths[0];
      return { ok: true, value: picked.canceled || !path ? null : picks.hold(path) };
    } catch (error) {
      const message = scrubDiagnosticSecrets(errorMessage(error));
      log.error({ err: message }, "git marketplace folder dialog failed");
      return { ok: false, code: "unavailable", message };
    }
  });
  handleHeld(channels.bootInstallsNotice, getBootInstallNotice);
  handleHeld(channels.bootInstallsDismiss, () => {
    setBootInstallNotice(null);
    return null;
  });

  const handleScheduler = <T>(channel: string, run: (scheduler: MarketplaceBackground, args: unknown[]) => Promise<T>) => {
    const send = command(channel, async (args: Record<number, unknown>): Promise<GitMarketplaceResult<T>> => {
      const scheduler = background;
      if (!scheduler) return { ok: false, code: "unavailable", message: "update checks have not started" };
      return answer(channel, () => run(scheduler, Object.assign([], args)));
    });
    admit(channel, (...args) => send({ ...args }));
  };
  handleScheduler(channels.updatesStatus, (scheduler) => scheduler.status());
  handleScheduler(channels.updatesCheck, (scheduler) => scheduler.checkNow());
  handleScheduler(channels.updatesApplyNow, (scheduler) => scheduler.applyNow());
  handleScheduler(channels.componentsApprove, (scheduler, [key, installId, consents]) =>
    scheduler.approveComponents(packageKey(key), text(installId, "installId", 64), reviewedConsents(consents)));

  const retryBoot = command(CHANNELS.bootstrap.retry, async () => {
    if (!background) return { ok: false, error: "the marketplace boot pass has not started" } as const;
    try {
      await background.retryBootInstalls();
    } catch (error) {
      const message = scrubDiagnosticSecrets(errorMessage(error));
      log.warn({ err: message }, "marketplace boot pass retry refused");
      return { ok: false, error: message } as const;
    }
    return { ok: true } as const;
  });
  ipcMain.handle(CHANNELS.bootstrap.retry, (event: IpcMainInvokeEvent) =>
    admitHostRendererSender(event, CHANNELS.bootstrap.retry) ? retryBoot({}) : UNAUTHORIZED_FRAME);

  return {
    getService: async () => (await loaded()).service,
    packageTransactionsIdle: () => current?.packageTransactionsIdle ?? true,
    settingsChanged: () => {
      void background?.settingsChanged().catch((error: unknown) => log.warn({ err: errorMessage(error) }, "marketplace settings recheck failed"));
      dropKeptArtifactsIfOff(deps, home);
    },
    startBackground() {
      if (background) return background.started;
      if (shutdown.signal.aborted) return Promise.resolve();
      if (unreadSettingsPath() !== undefined) {
        whenSettingsRead(() => this.startBackground());
        return Promise.resolve();
      }
      // Isolated tests skip boot updates unless exercising a scheduler with their own sources.
      if (isE2eTestRuntime() && !isE2eMarketplaceSchedulerRun()) {
        announce(deps, "bootstrap", { phase: "complete", installed: [], failed: [], skipped: { reason: "e2e-isolated" } });
        return Promise.resolve();
      }
      const power = createDesktopPower(powerMonitor);
      background = startMarketplaceBackground({
        service: async () => (await loaded()).service,
        appliedDefaults: () => AppliedDefaults.open(join(home, "packages", HOST_PACKAGE_RECORDS.defaultInstalls)),
        defaults: DEFAULT_INSTALLS,
        settings: () => {
          const marketplace = deps.settingsService.get("marketplace");
          return {
            updateNotices: resolveUpdateCheckEnabled(marketplace.updateCheckEnabled),
            ...(marketplace.updateCheckIntervalMs !== undefined ? { updateCheckIntervalMs: marketplace.updateCheckIntervalMs } : {}),
            skippedPluginUpdates: marketplace.skippedPluginUpdates,
            ...(marketplace.autoUpdate !== undefined ? { autoUpdate: marketplace.autoUpdate } : {}),
            ...(marketplace.autoUpdateSources ? { autoUpdateSources: marketplace.autoUpdateSources } : {}),
            ...(marketplace.autoUpdatePackages ? { autoUpdatePackages: marketplace.autoUpdatePackages } : {}),
          };
        },
        activity: conversationActivity(deps),
        publishStatus: gated((status) => announce(deps, "bootstrap", status)),
        publishNotice: gated((notice) => announce(deps, "bootInstalls", notice)),
        publishUpdates: gated((updates) => announce(deps, "updates", updates)),
        publishUpdateStatus: gated((status) => announce(deps, "updateStatus", status)),
        history: updateHistoryStore(join(home, "marketplaces", UPDATE_HISTORY_FILE)),
        onResume: (listener) => {
          power.on("resume", listener);
          return () => power.removeListener("resume", listener);
        },
        log: { info: (message) => log.info(message), warn: (message) => log.warn(message) },
      });
      return background.started;
    },
  };
}
