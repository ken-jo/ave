import type { GitMarketplacePort } from "./git-marketplace.js";
import { pickNativeFiles, pickNativeSavePath, showNativeMessage } from "../../main/desktop-approval-presentation.js";
import { t } from "../../i18n/index.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { LocalExecution, localHookConfinement } from "../../marketplace/content/local-execution.js";
import { LocalExtensionExecution } from "../../marketplace/content/local-extension-execution.js";
import { manifestAuthority } from "../../marketplace/resolve/manifest-rules.js";
import { openLocalFolder } from "../../marketplace/content/local-content-capture.js";
import { forgetRemovedWorkspaceReceipts, LocalContent } from "../../marketplace/content/local-content.js";
import { FilePolicySource, folderPolicyBlock } from "../../marketplace/sources/policy.js";
import { ConfirmationRequiredError } from "../../marketplace/errors.js";
import { broadcastPromptsUpdated } from "../prompt-broadcast.js";
import { registerShutdownHook } from "../../main/app-shutdown.js";
import { isHostWorkspaceConsumable } from "../../shared/host-workspace-gate.js";
import { isAuthorizedWorkspaceProjectRoot } from "../../main/project-root-authorization.js";
import { createLogger } from "../../lib/logger.js";
import { ipcMain, shell, type IpcMainInvokeEvent, type MessageBoxOptions, type OpenDialogOptions, type SaveDialogOptions } from "electron";
import { desktopCalls, wireObject } from "../../boot/desktop-loopback.js";
import { loopbackRequest } from "../../core-protocol/loopback-method.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { stageAgentPluginRecord, stageLocalAgentPlugin } from "../../marketplace/content/store.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { appVersionSatisfiesMin } from "../../shared/semver-compare.js";
import { MarketplaceError } from "../../marketplace/errors.js";
import { classifyInstall } from "../../marketplace/resolve/identity.js";
import type { ComponentConsent } from "../../shared/git-marketplace.js";
import { StudioCaptureError, type StudioConnectorConfirmation, type StudioLocalPreview, type StudioResult, type StudioWriteRequest } from "../../shared/plugin-studio.js";
import { PluginStudioStore } from "../../studio/store.js";
import { assertNoStoredCredentials, readLocalAgentPlugin, studioExportFiles, studioFileText, studioZip } from "../../studio/package.js";
import { listStudioParts, resolveStudioReferences } from "../../studio/references.js";
import { previewStudioConnector } from "../../studio/connector.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import { createCoreCommands } from "../core-command.js";
import type { IpcDeps } from "../types.js";
import type { InstalledContentRuntime } from "./marketplace-content.js";

type LocalPackage = Awaited<ReturnType<typeof readLocalAgentPlugin>>;
type Files = LocalPackage["files"];
interface PendingInstall { staged: ReturnType<typeof stageAgentPluginRecord>; expires: number }
const PREVIEW_LIFETIME_MS = 5 * 60_000;

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || value.length > 256) throw new Error(`${label} is invalid`);
  return value;
}

function writeRequest(value: unknown): StudioWriteRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Draft request is invalid");
  const input = value as StudioWriteRequest;
  string(input.name, "name");
  if (input.version !== undefined) string(input.version, "version");
  if (input.description !== undefined) string(input.description, "description");
  if (input.files !== undefined && (!Array.isArray(input.files) || input.files.length > 256
    || input.files.some((file) => !file || typeof file.path !== "string" || typeof file.text !== "string" || file.text.length > 64 * 1024))) throw new Error("Draft files are invalid");
  if (input.removePaths !== undefined && (!Array.isArray(input.removePaths) || input.removePaths.some((path) => typeof path !== "string"))) throw new Error("Draft removed paths are invalid");
  return input;
}

// The core asks and main shows the native dialog; a person answers in their own time.
const PERSON_DEADLINE_MS = Number.MAX_SAFE_INTEGER;
const openDialog = desktopCalls.request("core", "dialog/pickFiles", async ({ options }) => {
  const picked = await pickNativeFiles({ ...options as OpenDialogOptions });
  return { paths: picked.canceled ? [] : picked.filePaths };
});
const saveDialog = desktopCalls.request("core", "dialog/pickSavePath", async ({ options }) => {
  const picked = await pickNativeSavePath({ ...options as SaveDialogOptions });
  return picked.canceled || !picked.filePath ? {} : { path: picked.filePath };
});
const messageDialog = desktopCalls.request("core", "dialog/message", async ({ message }) =>
  // No answer, as in a run without windows, is the cancel button.
  ({ response: (await showNativeMessage({ ...message as unknown as MessageBoxOptions }))?.response ?? 0 }));
const pickPath = async (options: OpenDialogOptions) =>
  (await openDialog({ deadlineMs: PERSON_DEADLINE_MS, options: wireObject(options) })).paths[0];
const confirmed = async (options: { type: "question" | "warning"; message: string; detail: string; accept: string }) => {
  const { accept, ...shown } = options;
  const { response } = await messageDialog({ deadlineMs: PERSON_DEADLINE_MS,
    message: { ...shown, buttons: [t("common.cancel"), accept], defaultId: 0, cancelId: 0 } });
  return response === 1;
};

function result<T>(run: () => Promise<T>): Promise<StudioResult<T>> {
  return run().then((value) => ({ ok: true as const, value }), (error: unknown) => {
    const capture = error instanceof MarketplaceError ? error.cause : error;
    if (capture instanceof StudioCaptureError) {
      return { ok: false as const, code: capture.code, message: "Package capture failed" };
    }
    return { ok: false as const,
      code: error instanceof Error && /Connector (?:source|preview) changed before confirmation/u.test(error.message) ? "connector-changed" as const
        : error instanceof Error && /invalid|must|missing|changed|review|exceed|unsupported|cannot|needs|does not|conflict/i.test(error.message) ? "invalid-request" as const : "unavailable" as const,
      message: error instanceof Error ? error.message : "Studio operation failed" };
  });
}

export function registerPluginStudioHandlers(
  deps: IpcDeps,
  content: () => Promise<InstalledContentRuntime | null>,
  marketplace: () => Promise<Pick<GitMarketplacePort, "asOneOperation">>,
) {
  const store = new PluginStudioStore((serverId) => {
    if (!deps.mcpManager) throw new Error("Connector manager is unavailable");
    return deps.mcpManager.getStudioConnectorSummary(serverId);
  }, (serverId, preview) => {
    if (!deps.mcpManager) throw new Error("Connector manager is unavailable");
    return deps.mcpManager.assertStudioConnectorWriteSafe(serverId, preview);
  });
  const storedCredentials = (): Promise<string[]> => {
    if (!deps.mcpManager) throw new Error("Connector manager is unavailable");
    return deps.mcpManager.getStudioStoredCredentialValues();
  };
  const workspace = () => deps.conversationLoop?.getSessionProjectRoot?.() ?? undefined;
  let executable: LocalExecution | undefined;
  let local: Promise<LocalContent> | undefined;
  const getLocal = () => {
    const { conversationSurfaceRuntime, skillStore, agentProfileStore, personaPromptStore } = deps;
    if (!conversationSurfaceRuntime || !skillStore || !agentProfileStore || !personaPromptStore) {
      throw new Error("Local content runtime is unavailable");
    }
    local ??= FilePolicySource.open().then(async (policy) => {
      if (deps.mcpManager && deps.scriptHookManager) {
        executable ??= new LocalExecution(deps.mcpManager, deps.scriptHookManager, conversationSurfaceRuntime.publication, workspace);
      }
      const extensions = deps.pluginRuntime && deps.pluginMarketplace
        ? await LocalExtensionExecution.open(deps.pluginMarketplace, deps.pluginRuntime, conversationSurfaceRuntime.publication, workspace,
          async (name, run) => (await marketplace()).asOneOperation(run, [{ kind: "plugin", name }])) : undefined;
      const runtime = new LocalContent({ execution: executable, extensions, activity: conversationSurfaceRuntime.publication,
        skills: skillStore, agents: agentProfileStore, prompts: personaPromptStore, policy,
        checkFiles: async (files) => assertNoStoredCredentials(files, await storedCredentials()),
        onPublished: () => broadcastPromptsUpdated(deps),
        workspaceAllowed: (path) => isAuthorizedWorkspaceProjectRoot(path) && isHostWorkspaceConsumable(path),
        studioGuard: (name) => () => store.bindCompletedWrite(name),
      });
      try {
        await runtime.restore(join(homedir(), ".agents"));
        registerShutdownHook("local-content", () => runtime.close());
        return runtime;
      } catch (error) {
        runtime.close();
        local = undefined;
        throw error;
      }
    });
    return local;
  };
  if (deps.conversationSurfaceRuntime && deps.skillStore && deps.agentProfileStore && deps.personaPromptStore) {
    void getLocal().catch(() => createLogger("local-content").warn("Local content initialization failed"));
  }
  const pending = new Map<string, PendingInstall>();
  const channels = CHANNELS.pluginStudio;
  const sources = { skillStore: deps.skillStore, agentProfileStore: deps.agentProfileStore,
    personaPromptStore: deps.personaPromptStore, routinesStore: deps.routinesStore, mcpManager: deps.mcpManager };
  // A draft may be larger than one bounded frame.
  const { command } = createCoreCommands(loopbackRequest);
  /** Everything but the sender check runs in the core; `finish` is what only main can do with the answer. */
  const handle = <T>(channel: string, run: (...args: unknown[]) => Promise<T>, finish?: (reply: StudioResult<T>) => Promise<StudioResult<null>>): void => {
    const send = command(channel, (args: Record<number, unknown>) => result(() => run(...Object.assign([], args) as unknown[])));
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!admitHostRendererSender(event, channel)) return UNAUTHORIZED_FRAME;
      const reply = await send({ ...args });
      return finish ? finish(reply) : reply;
    });
  };
  const preview = (files: Files, local?: LocalPackage): StudioLocalPreview => {
    const staged = local?.record ? stageAgentPluginRecord(local.record) : stageLocalAgentPlugin(files, local?.declaredMinimum, local?.evidence);
    if (local && !local.record && (local.descriptor.kind !== "agent-plugin" || local.treeDigest !== staged.contentSha256
      || canonicalStringify(local.descriptor.payload.components) !== canonicalStringify(staged.content.components))) {
      throw new Error("Captured package differs from the install preview");
    }
    const appVersion = getAveAppVersion();
    const incompatible = staged.minAppVersion !== null && !appVersionSatisfiesMin(appVersion, staged.minAppVersion)
      ? { minAppVersion: staged.minAppVersion, appVersion }
      : null;
    const description = local?.record?.description
      ?? (JSON.parse(files.find((file) => file.path === "plugin.json")!.data.toString("utf8")) as { description?: string }).description ?? "";
    const previewId = randomUUID();
    const expires = Date.now() + PREVIEW_LIFETIME_MS;
    pending.set(previewId, { staged, expires });
    return { previewId, name: staged.plan.name, authoredVersion: staged.authoredVersion,
      generatedReceipt: staged.plan.authoredVersion === undefined ? null : staged.plan.version,
      diagnostics: local?.diagnostics ?? [], incompatible, description,
      files: files.map(({ path, data }) => ({ path, text: studioFileText(data) })),
      components: structuredClone(staged.content.components),
      // A plugin hook is confined by the wrap, or as a holder where the container backend is selected on macOS and
      // Linux. Windows keeps its own label: a holder there is decided per hook (Git Bash cannot start in a container).
      hookConfinement: localHookConfinement(),
      treeDigest: staged.contentSha256, expiresAt: new Date(expires).toISOString() };
  };
  const saveExport = async (files: Files): Promise<string | null> => {
    const manifest = JSON.parse(files.find((file) => file.path === "plugin.json")!.data.toString("utf8")) as { name: string; version: string };
    const { path } = await saveDialog({ deadlineMs: PERSON_DEADLINE_MS,
      options: { defaultPath: `${manifest.name}-${manifest.version}.zip`, filters: [{ name: "Plugin package", extensions: ["zip"] }] } });
    if (!path) return null;
    await writeFile(path, studioZip(files), { flag: "wx" });
    return path;
  };
  handle(channels.listDrafts, () => store.listDrafts());
  handle(channels.availableParts, () => listStudioParts(sources));
  handle(channels.readDraft, (name) => store.readDraft(string(name, "name")));
  handle(channels.writeDraft, async (input) => {
    const request = writeRequest(input);
    return store.writeDraft(request, undefined, await resolveStudioReferences(request, sources));
  });
  handle(channels.validateDraft, (name) => store.readDraft(string(name, "name")));
  handle(channels.connectorCopyPreview, (serverId) => {
    if (!deps.mcpManager) throw new Error("Connector manager is unavailable");
    return previewStudioConnector(deps.mcpManager, string(serverId, "serverId"));
  });
  handle(channels.confirmConnectorCopy, async (name, serverId, rawConfirmation) => {
    if (!deps.mcpManager) throw new Error("Connector manager is unavailable");
    if (!rawConfirmation || typeof rawConfirmation !== "object" || Array.isArray(rawConfirmation)) {
      throw new Error("Connector confirmation is invalid");
    }
    const confirmation = rawConfirmation as StudioConnectorConfirmation;
    const id = string(serverId, "serverId");
    return store.confirmConnectorCopy(string(name, "name"), id, await previewStudioConnector(deps.mcpManager, id), confirmation);
  });
  handle(channels.importPackage, async () => {
    const path = await pickPath({ properties: ["openFile", "openDirectory"], filters: [{ name: "Plugin package", extensions: ["zip"] }] });
    if (!path) return null;
    return store.importPackage(path);
  });
  handle(channels.reviewDraft, (name, digest) => store.reviewDraft(string(name, "name"), string(digest, "digest")));
  handle(channels.exportDraft, async (name, legacyProjection) => {
    if (typeof legacyProjection !== "boolean") throw new Error("Projection choice is invalid");
    const path = await saveExport(studioExportFiles(await store.reviewedFiles(string(name, "name")), legacyProjection,
      await storedCredentials()));
    if (!path) return null;
    await store.markShared(string(name, "name"));
    return path;
  });
  handle(channels.exportInstalled, async (name, legacyProjection) => {
    const installedName = string(name, "name");
    if (typeof legacyProjection !== "boolean") throw new Error("Projection choice is invalid");
    const runtime = await content();
    if (!runtime) throw new Error("Installed content is unavailable");
    const loaded = await runtime.store.load();
    const item = loaded.loaded.find(({ entry, content: entryContent }) => entry.kind === "agent-plugin"
      && entry.name === installedName && entryContent.kind === "agent-plugin");
    if (!item || item.content.kind !== "agent-plugin") throw new Error(`Installed plugin ${installedName} is unavailable`);
    return saveExport(studioExportFiles(item.content.files, legacyProjection, await storedCredentials()));
  });
  handle(channels.exportToCheckout, async (name) => {
    const draftName = string(name, "name");
    const files = studioExportFiles(await store.reviewedFiles(draftName), false, await storedCredentials());
    const root = await pickPath({ properties: ["openDirectory"], title: "Choose a marketplace checkout" });
    if (!root) return null;
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !(await lstat(join(root, ".git")).then(() => true, () => false))) {
      throw new Error("Select a git checkout root");
    }
    const parent = join(root, "agent-plugins");
    const existingParent = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existingParent?.isSymbolicLink() || (existingParent && !existingParent.isDirectory())) throw new Error("Package destination is not a directory");
    const target = join(parent, draftName);
    if (await lstat(target).then(() => true, () => false)) throw new Error("Package destination already exists");
    await mkdir(parent, { recursive: true });
    await mkdir(target);
    for (const file of files) {
      const path = join(target, ...file.path.split("/"));
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, file.data, { flag: "wx" });
    }
    await store.markShared(draftName);
    return { path: target, steps: ["Run the repository checker", "Review and commit the package", "Open a pull request"] };
  });
  handle(channels.previewInstallFromFile, async () => {
    const path = await pickPath({ properties: ["openFile", "openDirectory"], filters: [{ name: "Plugin package", extensions: ["zip"] }] });
    if (!path) return null;
    const local = await readLocalAgentPlugin(path);
    return preview(local.files, local);
  });
  handle(channels.runLocalDraft, async (value) => {
    const name = string(value, "name");
    const bind = () => store.bindCompletedWrite(name);
    await bind();
    return (await getLocal()).add(store.localPackagePath(name), "plugins", { studioGuard: bind, studioDraft: name });
  });
  handle(channels.listLocalContent, async () => (await getLocal()).list(workspace()));
  handle(channels.reloadLocalContent, async () => {
    const runtime = await getLocal();
    return runtime.reload(workspace());
  });
  handle(channels.openLocalAuthoringDirectory, async () => {
    const path = join(homedir(), ".agents");
    const policy = await FilePolicySource.open();
    if (!policy.load.ok || folderPolicyBlock(policy.load.policy, path)) throw new Error("Managed policy refused the authoring directory");
    await mkdir(path, { recursive: true });
    const folder = await openLocalFolder(path);
    if (folderPolicyBlock(policy.load.policy, folder.root.path)) throw new Error("Managed policy refused the authoring directory");
    return folder.root.path;
  }, async (reply) => {
    if (!reply.ok) return reply;
    return await shell.openPath(reply.value)
      ? { ok: false, code: "unavailable", message: "Could not open the authoring directory" }
      : { ok: true, value: null };
  });
  handle(channels.approveLocalExecution, async (rawId, rawApprovals) => {
    if (!Array.isArray(rawApprovals) || rawApprovals.length > 128) throw new Error("Component approvals are invalid");
    const choice: unknown = rawApprovals[0];
    if (rawApprovals.length === 1 && choice && typeof choice === "object" && "kind" in choice && choice.kind === "extension") {
      if (!("digest" in choice) || typeof choice.digest !== "string" || !/^[a-f0-9]{64}$/u.test(choice.digest)
        || !("action" in choice) || (choice.action !== "use" && choice.action !== "restore" && choice.action !== "revoke")) {
        throw new Error("Local extension decision is invalid");
      }
      const selectedWorkspace = workspace();
      return (await getLocal()).decideExtension(string(rawId, "id"),
        { kind: "extension", digest: choice.digest, action: choice.action }, selectedWorkspace,
        async (candidate, digest) => {
          const { build } = candidate;
          const manifest = build.files.find(({ path }) => path === "plugin.json");
          if (!manifest) throw new Error("Local extension manifest is missing");
          const definition = build.manifest.process ?? build.manifest.entry;
          const authority = manifestAuthority(JSON.parse(manifest.data.toString("utf8")));
          const detail = [candidate.path, t(candidate.source.scope === "project" ? "pluginStudio.projectScope" : "pluginStudio.profileScope"),
            JSON.stringify(definition), JSON.stringify(authority), digest].join("\n");
          return await confirmed({ type: "question", message: t("pluginStudio.reviewLocalExtension", { name: build.name, version: build.version }),
            detail, accept: t("pluginStudio.useLocalBuild") }) && workspace() === selectedWorkspace;
        });
    }
    const approvals = rawApprovals.map((value: unknown) => {
      if (!value || typeof value !== "object" || !("digest" in value) || typeof value.digest !== "string") {
        throw new Error("Component approval is invalid");
      }
      if ("kind" in value) {
        if (value.kind !== "hook" || !("index" in value) || typeof value.index !== "number" || !Number.isInteger(value.index)) {
          throw new Error("Hook approval is invalid");
        }
        return { kind: "hook" as const, index: value.index, digest: value.digest };
      }
      if (!("name" in value) || typeof value.name !== "string") throw new Error("MCP approval is invalid");
      return { name: value.name, digest: value.digest };
    });
    return (await getLocal()).approveExecution(string(rawId, "id"), approvals, workspace());
  });
  handle(channels.unlinkLocalFolder, async (id) => {
    const runtime = await getLocal();
    const sourceId = string(id, "id");
    if (!runtime.list(workspace()).some((source) => source.id === sourceId && !source.automatic)) {
      throw new Error("Local content source is unavailable");
    }
    await runtime.detach(sourceId);
    return runtime.list(workspace());
  });
  handle(channels.trustLocalProject, async () => {
    const project = workspace();
    if (!project) throw new Error("Open a project before trusting local customizations");
    const runtime = await getLocal();
    if (await confirmed({ type: "question", message: t("pluginStudio.trustProjectConfirm"), detail: project, accept: t("pluginStudio.trustProjectAccept") })
      && workspace() === project) {
      for (const kind of ["skills", "plugins"] as const) {
        await runtime.add(join(project, ".agents", kind), kind, { workspace: project, automatic: true });
      }
    }
    return runtime.list(workspace());
  });
  handle(channels.linkLocalFolder, async (mode) => {
    if (mode !== "plugins-and-skills" && mode !== "project-skills" && mode !== "profile-skills") {
      throw new Error("Local folder scope is invalid");
    }
    const project = mode === "project-skills" ? workspace() : undefined;
    if (mode === "project-skills" && !project) throw new Error("Open a project before registering its skill folder");
    const kind = mode === "plugins-and-skills" ? "mixed" : "skills";
    const path = await pickPath({ properties: ["openDirectory"] });
    if (!path) return null;
    if (project && workspace() !== project) throw new Error("Workspace changed while choosing a skill folder");
    const runtime = await getLocal();
    try {
      return await runtime.add(path, kind, { workspace: project });
    } catch (error) {
      if (!(error instanceof ConfirmationRequiredError)) throw error;
      return await confirmed({ type: "warning", message: t("pluginStudio.networkFolderConfirm"), detail: path, accept: t("pluginStudio.linkFolder") })
        ? runtime.add(path, kind, { networkConsented: true, workspace: project }) : null;
    }
  });
  handle(channels.installFromFile, async (rawId, rawApprovals) => {
    const previewId = string(rawId, "previewId");
    const selected = pending.get(previewId);
    pending.delete(previewId);
    if (!selected || selected.expires < Date.now()) throw new Error("Install preview expired; review the package again");
    if (!Array.isArray(rawApprovals)) throw new Error("Component approvals are invalid");
    const { staged } = selected;
    if (staged.minAppVersion !== null && !appVersionSatisfiesMin(getAveAppVersion(), staged.minAppVersion)) {
      throw new Error(`This package needs app version ${staged.minAppVersion} or later`);
    }
    const runtime = await content();
    if (!runtime) throw new Error("Installed content is unavailable");
    const installed = runtime.store.installed("agent-plugin", staged.plan.name);
    if (installed?.sourceId === null && installed.version !== null) {
      const action = classifyInstall(staged.plan, installed);
      if (action.action === "replace" && (action.direction === "downgrade" || action.direction === "reinstall")) {
        throw new Error("A local plugin update needs a higher version or changed contents");
      }
    }
    const components = staged.content.components;
    const seenMcp = new Set<string>();
    const seenHooks = new Set<number>();
    const componentConsents: ComponentConsent[] = rawApprovals.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Component approval is invalid");
      if ("kind" in item) {
        if (item.kind !== "hook" || !Number.isInteger(item.index) || typeof item.digest !== "string"
          || components.hooks[item.index]?.digest !== item.digest || seenHooks.has(item.index)) {
          throw new Error("Hook approval does not match the reviewed package");
        }
        seenHooks.add(item.index);
        return { kind: "hook", index: item.index, digest: item.digest };
      }
      if (typeof item.name !== "string" || typeof item.digest !== "string"
        || !Object.hasOwn(components.mcpServers, item.name)
        || components.mcpServers[item.name]?.digest !== item.digest || seenMcp.has(item.name)) {
        throw new Error("MCP approval does not match the reviewed package");
      }
      seenMcp.add(item.name);
      return { name: item.name, digest: item.digest };
    });
    await runtime.store.install(staged, { componentConsents, repair: true });
    await runtime.reload();
    return { name: staged.plan.name, version: staged.plan.version, sourceId: null };
  });
  return {
    forgetLocalReceipts: async (intent: Parameters<LocalContent["forgetWorkspaceReceipts"]>[0]): Promise<void> => {
      if (local || executable) await (await getLocal()).forgetWorkspaceReceipts(intent);
      else await forgetRemovedWorkspaceReceipts(intent);
    },
    revokeLocalComponent: async (...[pluginId, kind, localId]: Parameters<LocalContent["revokeComponent"]>) =>
      (await getLocal()).revokeComponent(pluginId, kind, localId, workspace()),
  };
}
