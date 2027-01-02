// Load installed content lazily during renderer hydration; settings own activation and removal defaults.
import { ipcMain, protocol } from "electron";
import { join } from "node:path";
import { CHANNELS } from "../../contract/app-contract.js";
import { createLogger } from "../../lib/logger.js";
import { installedContentRevocation, InstalledContentService, type InstalledAgentPlugin } from "../../marketplace/content/service.js";
import type { AgentPluginMcpRuntime } from "../../marketplace/content/agent-plugin-mcp-runtime.js";
import type { AgentPluginHookRuntime } from "../../marketplace/content/agent-plugin-hook-runtime.js";
import { ContentStore, type ContentActivation, type ContentSelection } from "../../marketplace/content/store.js";
import type { ParsedContent } from "../../marketplace/content/kinds.js";
import type { LedgerEntry } from "../../marketplace/content/ledger.js";
import { MarketplaceError } from "../../marketplace/errors.js";
import { type LegacyActivations } from "../../marketplace/migration/legacy-content.js";
import { installContentAssetProtocolHandler } from "../../main/content-asset-protocol.js";
import { installedFontStack, type InstalledContentResult, type InstalledContentView } from "../../shared/installed-content.js";
import { isMarketplaceEligibleLLMVendor } from "../../shared/llm-vendor-defaults.js";
import { aveHome } from "../../shared/ave-home.js";
import { bindAveHomeAuthority, bindAveHomeFiles, publishAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { commitContentProjections, type ContentProjectionCommit, type PreparedContentProjection } from "../../marketplace/content/projection-turn.js";
import { errorMessage } from "../../shared/error-message.js";
import type { ComponentConsent, HookComponentConsent, McpComponentConsent } from "../../shared/git-marketplace.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { IpcDeps } from "../types.js";
import { unreadSettingsPath, whenSettingsRead } from "../../data/settings-read-state.js";
import { broadcastSettingsSnapshot, mutateMarketplaceProviderPresets } from "./settings.js";
import { announceStateChange } from "../state-changes.js";
import { createCoreCommands } from "../core-command.js";
import { announceExtensionChange } from "../extension-changes.js";
import { agentPluginStorageName } from "../../plugins/agent-plugin-manifest.js";
import { agentPluginDataRoot } from "../../marketplace/content/agent-plugin-data.js";
import { TOMBSTONE_SUBDIR } from "../../plugins/installed-entry-layout.js";
import { confinedProcessesMayBeRunning } from "../../lib/confined-process-phase.js";
import { proveRemoval, removeContent } from "../../marketplace/content/removal.js";
import { randomBytes } from "node:crypto";
import { bundledCredentialKey } from "../../mcp/bundled-credential.js";

const log = createLogger("marketplace-content");

function contentPackagesRoot(home: string = aveHome()): string {
  return join(home, "packages");
}

function assertPackageNotRevoked(entry: LedgerEntry): void {
  const revocation = installedContentRevocation(entry);
  if (revocation !== null) throw new MarketplaceError("PACKAGE_REVOKED", revocation);
}

// Migrate existing package activations without retaining obsolete locale registrations.
export function legacyContentSettings(deps: IpcDeps): {
  activations: LegacyActivations;
} {
  const settings = deps.settingsService;
  const marketplace = settings.get("marketplace");
  return {
    activations: {
      providers: [...marketplace.installedProviderIds, ...marketplace.installedProviderPresets.map((preset) => preset.providerId)],
    },
  };
}

// Use normal settings paths for activation; failed writes roll the store back to the prior install.
export function createContentActivation(deps: IpcDeps, mcpRuntime?: AgentPluginMcpRuntime, hookRuntime?: AgentPluginHookRuntime): ContentActivation {
  const settings = deps.settingsService;
  const afterPersist = async (what: string, finishError: { message: string } | null, broadcast = false) => {
    if (finishError) log.warn({ err: finishError.message }, `${what}: settings saved, refresh failed`);
    if (!broadcast) return;
    try {
      await broadcastSettingsSnapshot(deps);
    } catch (error) {
      log.warn({ err: errorMessage(error) }, `${what}: settings saved, broadcast failed`);
    }
  };
  const connectionsWithout = (connectionId: string) =>
    settings.get("marketplace").installedMessagingConnections.filter((entry) => entry.connectionId !== connectionId);
  const selectedSettings = (entry: LedgerEntry | undefined) => {
    if (!entry?.origin.installId) throw new Error("Marketplace content has no install identity");
    return { [`${entry.kind}:${entry.name}`]: entry.origin.installId };
  };
  const heldBySettings = (content: ParsedContent): boolean => {
    const marketplace = settings.get("marketplace");
    return content.kind === "provider"
      ? "vendor" in content
        ? marketplace.installedProviderIds.includes(content.vendor.providerId)
        : marketplace.installedProviderPresets.some((preset) => preset.providerId === content.preset.providerId)
      : content.kind === "messaging-connection" && marketplace.installedMessagingConnections.some((entry) => entry.connectionId === content.connection.connectionId);
  };

  const prepareAgentPluginActivation = (content: ParsedContent & { kind: "agent-plugin" }, entry: LedgerEntry, dir: string | undefined, componentConsents: readonly ComponentConsent[]) => {
    if (!mcpRuntime || !dir) throw new Error("agent plugin MCP activation requires its installed directory and runtime");
    if (content.components.hooks.length > 0 && !hookRuntime) throw new Error("agent plugin hook activation requires its hook runner");
    const item = { name: entry.name, version: entry.version, generationId: entry.origin.contentSha256, dir, content };
    if (componentConsents.some((consent) => "kind" in consent && consent.kind === "extension")) {
      throw new Error("an extension component consent does not apply to an agent plugin");
    }
    const hookConsents = componentConsents.filter((consent): consent is HookComponentConsent => "kind" in consent && consent.kind === "hook");
    const mcpConsents = componentConsents.filter((consent): consent is McpComponentConsent => !("kind" in consent));
    if (hookConsents.length > 0 && !hookRuntime) throw new Error("hook consent requires the hook runner");
    return { item, mcpRuntime, hookConsents, mcpConsents };
  };

  const activateAgentPlugin = async (content: ParsedContent & { kind: "agent-plugin" }, entry: LedgerEntry, dir: string | undefined, componentConsents: readonly ComponentConsent[], select?: ContentSelection) => {
    assertPackageNotRevoked(entry);
    const { item, mcpRuntime, hookConsents, mcpConsents } = prepareAgentPluginActivation(content, entry, dir, componentConsents);
    const retired: Promise<void>[] = [];
    const preparations = [async (commit: ContentProjectionCommit) => {
      retired.push((await mcpRuntime.activate(item, mcpConsents, commit, { deferConnections: select !== undefined })).retired);
    }];
    if (hookRuntime) preparations.unshift(async (commit) => {
      retired.push((await hookRuntime.activate(item, hookConsents, commit)).retired);
    });
    const admitPublication = bindAveHomeAuthority(item.dir);
    await commitContentProjections(preparations, async (projections) => {
      const publication = {
        validate: () => {
          assertPackageNotRevoked(entry);
          projections?.validate();
        },
        publish: () => projections?.publish(),
      };
      if (select) await select(publication);
      else publishAveHomeAuthority(admitPublication, () => {
        publication.validate();
        publication.publish();
      });
    });
    return { retired: Promise.all(retired).then(() => undefined) };
  };

  const activation: ContentActivation = {
    async prepareHeldSettingsRepair(key) {
      settings.prepareHeldSettingsRepair(key);
    },
    assertSettingsSelectionChange(kind, name) {
      settings.assertMarketplaceContentSelectionChange(kind, name);
    },
    providerCredentialRevision(preset, installId) {
      return settings.marketplaceProviderCredentialRevision(preset, installId);
    },
    async approveComponents(entry: LedgerEntry, content: ParsedContent & { kind: "agent-plugin" }, dir: string, consents: readonly ComponentConsent[]) {
      await activation.activate(content, entry, null, false, dir, consents);
    },
    async activate(content: ParsedContent, entry: LedgerEntry, previous: LedgerEntry | null, adopt: boolean, dir?: string, componentConsents: readonly ComponentConsent[] = [], select?: ContentSelection | null, validateSettingsSelection?: () => void) {
      if (content.kind === "agent-plugin") return activateAgentPlugin(content, entry, dir, componentConsents, select ?? undefined);
      assertPackageNotRevoked(entry);
      const validateMarketplaceContent = () => {
        validateSettingsSelection?.();
        assertPackageNotRevoked(entry);
      };
      if (componentConsents.length > 0) throw new Error("component consent applies only to an agent plugin");
      if (!previous && heldBySettings(content)) {
        if (adopt) {
          if (select === null) {
            const marketplace = settings.get("marketplace");
            if ((content.kind === "provider" && "preset" in content && !marketplace.installedProviderPresets.some((preset) => isDeepStrictEqual(preset, content.preset)))
              || (content.kind === "messaging-connection" && !marketplace.installedMessagingConnections.some((connection) => isDeepStrictEqual(connection, content.connection)))) {
              throw new MarketplaceError("PACKAGE_ID_CONFLICT", "The existing declaration does not match the package");
            }
            await settings.patch({ marketplace: { contentSelections: selectedSettings(entry) } }, { validateMarketplaceContent });
          }
          return { retired: Promise.resolve() };
        }
        throw new MarketplaceError("PACKAGE_ID_CONFLICT", "settings already hold this id from another install; remove it there first");
      }
      if (!previous && (content.kind === "skill" || content.kind === "agent")) {
        const held = content.kind === "skill" ? await deps.skillStore?.userSkillFile(entry.name) : await deps.agentProfileStore?.userProfileFile(entry.name);
        if (held) throw new MarketplaceError("PACKAGE_ID_CONFLICT", `${held} already defines ${content.kind} ${entry.name}; rename or remove it first`);
      }
      assertPackageNotRevoked(entry);
      if (content.kind === "provider" && "vendor" in content) {
        // Bundled vendor configuration belongs to Settings, independent of package metadata.
        if (select === null) await settings.patch({ marketplace: { contentSelections: selectedSettings(entry) } }, { validateMarketplaceContent });
      } else if (content.kind === "provider") {
        const { finishError } = await mutateMarketplaceProviderPresets(deps, () => select === null
          ? settings.installMarketplaceProviderPreset(content.preset, selectedSettings(entry), validateMarketplaceContent, entry.settingsBinding?.credentialRevision)
          : settings.installMarketplaceProviderPreset(content.preset));
        await afterPersist(`activating ${entry.name}`, finishError);
      } else if (content.kind === "messaging-connection") {
        await settings.patch({ marketplace: {
          installedMessagingConnections: [...connectionsWithout(content.connection.connectionId), content.connection],
          ...(select === null ? { contentSelections: selectedSettings(entry) } : {}),
        } }, { validateMarketplaceContent });
        await afterPersist(`activating ${entry.name}`, null, true);
      }
      await select?.({ validate: () => assertPackageNotRevoked(entry), publish() {} });
      // Reload passive content before retiring the replaced install's files.
      return { retired: Promise.resolve() };
    },
    async deactivate(entry: Pick<LedgerEntry, "kind" | "name">, _content: ParsedContent | null, _dir?: string, select?: ContentSelection | null, validateSettingsSelection?: () => void, removal?: LedgerEntry) {
      if (entry.kind === "agent-plugin") {
        if (!mcpRuntime) throw new Error("agent plugin MCP deactivation requires its runtime");
        if (select) {
          const retired: Promise<void>[] = [];
          const preparations = [async (commit: ContentProjectionCommit) => {
            const servers = await mcpRuntime.deactivate(entry.name, commit);
            if (servers) retired.push(servers.retired);
          }];
          if (hookRuntime) preparations.unshift(async (commit) => {
            const hooks = await hookRuntime.deactivate(entry.name, commit);
            if (hooks) retired.push(hooks.retired);
          });
          await commitContentProjections(preparations, select);
          return { retired: Promise.all(retired).then(() => undefined) };
        }
        await mcpRuntime.deactivate(entry.name);
        await hookRuntime?.deactivate(entry.name);
        return;
      }
      const appearance = settings.get("appearance");
      const what = `deactivating ${entry.name}`;
      const validation = { validateMarketplaceContent: validateSettingsSelection };
      if (entry.kind === "provider") {
        const contentSelections = select === null ? selectedSettings(removal) : undefined;
        const uninstallVendor = () => {
          const installedProviderIds = settings.get("marketplace").installedProviderIds.filter((id) => id !== entry.name);
          return contentSelections
            ? settings.patch({ marketplace: { installedProviderIds, contentSelections } }, validation)
            : settings.patch({ marketplace: { installedProviderIds } });
        };
        const { finishError } = await mutateMarketplaceProviderPresets(deps, () =>
          isMarketplaceEligibleLLMVendor(entry.name)
            ? uninstallVendor()
            : contentSelections
              ? settings.uninstallMarketplaceProviderPreset(entry.name, contentSelections, validateSettingsSelection)
              : settings.uninstallMarketplaceProviderPreset(entry.name),
        );
        if (contentSelections) await settings.deleteUnusedProviderKeys();
        await afterPersist(what, finishError);
        return;
      }
      if (entry.kind === "messaging-connection") {
        const installedMessagingConnections = connectionsWithout(entry.name);
        if (select === null) {
          await settings.patch({ marketplace: { installedMessagingConnections, contentSelections: selectedSettings(removal) } }, validation);
        } else await settings.patch({ marketplace: { installedMessagingConnections } });
      } else if (entry.kind === "font" && appearance.font?.family === installedFontStack(entry.name)) {
        await select?.();
        if (select) {
          try { await settings.patch({ appearance: { ...appearance, font: { ...appearance.font, family: "system" } } }); }
          catch (error) { log.warn({ err: errorMessage(error) }, "Content removed, appearance update failed"); }
        } else {
          await settings.patch({ appearance: { ...appearance, font: { ...appearance.font, family: "system" } } });
        }
      } else {
        return;
      }
      await afterPersist(what, null, true);
    },
  };
  return activation;
}

type InstalledContentPort = Pick<InstalledContentService, "installed" | "servedFile">;

export interface InstalledContentRuntime {
  store: ContentStore;
  service: InstalledContentPort;
  reload(): Promise<void>;
  removeAgentPluginData(name: string, serverNames: readonly string[]): Promise<void>;
  componentApprovals(name: string): Promise<AgentPluginComponentApprovals>;
  callsInFlight(name: string): boolean;
  mcpDiagnostics(): NonNullable<InstalledContentView["mcpDiagnostics"]>;
}

interface AgentPluginComponentApprovals {
  mcpServers: Array<{ name: string; approvalDigest: string | null; approved: boolean; recordDigest: string | null }>;
  hooks: Array<{ index: number; approvalDigest: string | null; approved: boolean; recordDigest: string | null }>;
}

export async function removeAgentPluginData(
  settings: Pick<IpcDeps["settingsService"], "deleteSecret" | "getSecret">,
  name: string,
  serverNames: readonly string[],
  unreachable: () => boolean,
): Promise<void> {
  const storageName = agentPluginStorageName(name);
  const operations = serverNames.map(async (server) => {
    const key = bundledCredentialKey({ kind: "agent-plugin", name }, server);
    const proof = await proveRemoval({
      kind: "credential", key, read: (slot) => settings.getSecret(slot), erase: (slot) => settings.deleteSecret(slot),
    }, unreachable);
    if (proof) await removeContent(proof);
  });
  operations.push((async () => {
    const dataRoot = agentPluginDataRoot();
    const path = join(dataRoot, storageName);
    const live = confinedProcessesMayBeRunning();
    const parent = join(dataRoot, TOMBSTONE_SUBDIR);
    const destination = join(parent, `${storageName}-${Date.now()}-${randomBytes(4).toString("hex")}`);
    if (live && unreachable()) await bindAveHomeFiles(parent).mkdir(parent, { recursive: true });
    const proof = await proveRemoval(live ? { kind: "move", path, destination } : { kind: "tree", path },
      () => unreachable() && (live || !confinedProcessesMayBeRunning()));
    if (proof) await removeContent(proof);
  })());
  const results = await Promise.allSettled(operations);
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason), "agent plugin data removal failed");
}

function preparePassiveContent(deps: IpcDeps, prepared: ReturnType<InstalledContentService["prepare"]>): PreparedContentProjection {
  const skills = prepared.instructions.filter((item) => item.kind === "skill");
  const agents = prepared.instructions.filter((item) => item.kind === "agent");
  const publishAgentPlugins = prepareAgentPluginProjections(deps, prepared.agentPlugins);
  return {
    validate: prepared.validate,
    publish: () => {
      prepared.publish();
      deps.skillStore?.setInstalledPackages(skills);
      deps.agentProfileStore?.setInstalledPackages(agents);
      publishAgentPlugins();
    },
  };
}

function prepareAgentPluginProjections(deps: IpcDeps, agentPlugins: readonly InstalledAgentPlugin[]): () => void {
  const skills = deps.skillStore?.prepareInstalledAgentPlugins(agentPlugins);
  const profiles = deps.agentProfileStore?.prepareInstalledAgentPlugins(agentPlugins);
  const prompts = deps.personaPromptStore?.prepareInstalledAgentPlugins(agentPlugins);
  return () => {
    skills?.();
    profiles?.();
    prompts?.();
  };
}

function registerInstalledCredentialSource(deps: IpcDeps, service: InstalledContentService, store: ContentStore, mcpRuntime: AgentPluginMcpRuntime): void {
  // Publish the installed set even without servers to retire stale sign-ins; failed loads cannot vouch for completeness.
  deps.mcpManager.registerBundledCredentialSource("agent-plugin", {
    installedPackages: async () => (store.hasCurrentInventory() && service.installed().broken.length === 0
      ? new Set(service.installedAgentPluginRuntime().map((item) => item.name)) : undefined),
    list: () => service.installedAgentPluginRuntime().flatMap((item) => Object.entries(item.content.components.mcpServers).map(([serverName, server]) => ({
      packageName: item.name, serverName, transport: server.transport,
      ...(server.transport === "stdio" ? { command: server.command, args: server.args, env: server.env,
        apiKeyEnv: server.apiKeyEnv } : { url: server.url, apiKeyHeader: server.apiKeyHeader }),
      ...(server.auth ? { auth: server.auth } : {}),
    }))),
    reconnect: async (packageName, serverName) => {
      const item = service.installedAgentPluginRuntime().find((installed) => installed.name === packageName);
      if (!item || !Object.hasOwn(item.content.components.mcpServers, serverName)) throw new Error("bundled MCP component is no longer installed");
      await mcpRuntime.reconnect(item, serverName);
      announceExtensionChange(deps, { change: "content" });
    },
  });
}

async function reloadContent(deps: IpcDeps, root: string, service: InstalledContentService, store: ContentStore, mcpRuntime: AgentPluginMcpRuntime, hookRuntime?: AgentPluginHookRuntime): Promise<void> {
  const prepared = await service.prepareReload();
  for (const broken of prepared.view.broken) log.warn(broken, "installed content package not applied");
  const agentPlugins = prepared.agentPluginRuntime;
  if (agentPlugins.some((item) => item.content.components.hooks.length > 0) && !hookRuntime) {
    throw new Error("installed agent plugin hooks require the hook runner");
  }
  const passive = preparePassiveContent(deps, prepared);
  const runtime: Array<(commit: ContentProjectionCommit) => Promise<unknown>> = [
    (commit) => mcpRuntime.sync(agentPlugins, commit),
  ];
  if (hookRuntime) runtime.unshift((commit) => hookRuntime.sync(agentPlugins, commit));
  const admitPublication = bindAveHomeAuthority(root);
  await commitContentProjections(runtime, async (projections) => {
    publishAveHomeAuthority(admitPublication, () => {
      passive.validate();
      projections?.validate();
      projections?.publish();
      passive.publish();
      registerInstalledCredentialSource(deps, service, store, mcpRuntime);
    });
  });
  announceStateChange(deps, { change: "prompts" });
}

// An unreadable ledger leaves packages unapplied and logs the failure without stopping the app.
export async function loadInstalledContent(deps: IpcDeps, assetToken: string, root: string = contentPackagesRoot()): Promise<InstalledContentRuntime> {
  const [{ AgentPluginMcpRuntime }, hooks] = await Promise.all([
    import("../../marketplace/content/agent-plugin-mcp-runtime.js"),
    deps.scriptHookManager ? import("../../marketplace/content/agent-plugin-hook-runtime.js") : undefined,
  ]);
  const generations = deps.pluginBundleLifecycle;
  if (!generations) throw new Error("installed content requires the extension generation lifecycle");
  const mcpRuntime = new AgentPluginMcpRuntime(deps.mcpManager, generations, {
    onConnectionChanged: () => announceExtensionChange(deps, { change: "content" }),
  });
  const hookRuntime = hooks && deps.scriptHookManager ? new hooks.AgentPluginHookRuntime(deps.scriptHookManager, generations) : undefined;
  let service: InstalledContentService;
  const store = await ContentStore.open({
    root,
    sharedAuthority: deps.settingsService,
    activation: createContentActivation(deps, mcpRuntime, hookRuntime),
    prepareProjection: (content) => preparePassiveContent(deps, service.prepare(content)),
    settingsSelections: () => deps.settingsService.getSavedMarketplaceContentSelection(),
    hasRetainedInventory: () => deps.mcpManager.hasRetainedAgentPluginOAuth(),
    revokeAgentPluginOAuth: (name) => deps.mcpManager.revokeAgentPluginOAuth(name),
  });
  const swept = await store.sweep();
  if (swept.length > 0) log.info({ count: swept.length }, "removed install directories no installed package names");
  await deps.settingsService.deleteUnusedProviderKeys();
  service = new InstalledContentService(store, assetToken);
  const reload = () => reloadContent(deps, root, service, store, mcpRuntime, hookRuntime);
  await reload();
  return {
    store,
    service,
    reload,
    async removeAgentPluginData(name, serverNames) {
      await removeAgentPluginData(deps.settingsService, name, serverNames, () =>
        store.hasCurrentInventory() && !store.installed("agent-plugin", name));
    },
    async componentApprovals(name) {
      return { mcpServers: await mcpRuntime.approvals(name), hooks: (await hookRuntime?.approvals(name)) ?? [] };
    },
    mcpDiagnostics() {
      return service.installedAgentPluginRuntime().flatMap(item => [
        ...(item.content.mcpDiagnostics ?? []),
        ...mcpRuntime.diagnostics(item.name, item.generationId),
      ]);
    },
    callsInFlight(name) {
      return mcpRuntime.hasCallsInFlight(name) || (hookRuntime?.hasCallsInFlight(name) ?? false);
    },
  };
}

// Register the asset scheme before windows load; lazy store reads keep unused processes out of package storage.
export function registerMarketplaceContentHandlers(
  deps: IpcDeps,
  assetToken: string = `t${randomBytes(16).toString("hex")}`,
  load: () => Promise<InstalledContentRuntime> = () => loadInstalledContent(deps, assetToken),
): () => Promise<InstalledContentRuntime | null> {
  let ready: Promise<InstalledContentRuntime | null> | null = null;
  const loaded = () =>
    (ready ??= load().catch((error: unknown) => {
      log.error({ err: errorMessage(error) }, "installed content could not be loaded");
      return null;
    }));
  const { command } = createCoreCommands();
  const servedFile = command("content.servedFile", async ({ kind, name, path }: { kind: string; name: string; path: string }) =>
    (await loaded())?.service.servedFile(kind, name, path) ?? null);
  installContentAssetProtocolHandler(protocol, assetToken, (kind, name, path) => servedFile({ kind, name, path }));
  const announceContent = () => { announceExtensionChange(deps, { change: "content" }); };
  deps.settingsService.onChanged("marketplaceContentRecoveryRequired", () => { whenSettingsRead(announceContent); });

  const installed = command(CHANNELS.marketplaceContent.installed, async (): Promise<InstalledContentResult> => {
    const runtime = await loaded();
    if (!runtime) return { ok: false, error: "installed-content-unavailable" };
    if (!deps.pluginBundleLifecycle) throw new Error("installed content requires the extension generation lifecycle");
    const content = runtime.service.installed();
    // What is installed is judged by the settings: while they cannot be read, no package is in doubt and no restart helps.
    const settingsRead = unreadSettingsPath() === undefined;
    const targets = !settingsRead ? [] : runtime.store.lifecycle().flatMap((state) => {
      if (state.state === "settled" || state.state === "removed") return [];
      const { kind, name, canRepair, canRemove } = state.target;
      if (kind === "language") {
        log.warn({ kind }, "Payload retained without a supported recovery identity");
        return [];
      }
      return [{ kind, name, canRepair, canRemove }];
    });
    const recovery = targets.map(({ kind, name }) => `${kind}:${name}`);
    const repair = targets.filter(({ canRepair }) => canRepair).map(({ kind, name }) => `${kind}:${name}`);
    const hold = settingsRead && runtime.store.hasRecoveryHold();
    return { ok: true, content: {
      ...content,
      mcpDiagnostics: runtime.mcpDiagnostics(),
      ...(recovery.length || hold ? { marketplaceRecoveryPackages: recovery } : {}),
      ...(repair.length ? { marketplaceRepairPackages: repair } : {}),
      ...(hold && !repair.length && !targets.some(({ canRemove }) => canRemove) ? { marketplaceInventoryHeld: true as const } : {}),
      ...(runtime.store.restartEndsPause() ? { marketplaceRestartNeeded: true as const } : {}),
      routineTemplates: [...content.routineTemplates, ...deps.pluginBundleLifecycle.listRoutineTemplates()],
    } };
  });
  ipcMain.handle(CHANNELS.marketplaceContent.installed, (event) =>
    admitHostRendererSender(event, CHANNELS.marketplaceContent.installed) ? installed({}) : UNAUTHORIZED_FRAME);

  return loaded;
}
import { isDeepStrictEqual } from "node:util";
