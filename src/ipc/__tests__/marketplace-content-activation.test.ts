import { usePreparedConfigurationHome } from "../../__tests__/support/configuration-owner.js";
import { wirePackageGenerations } from "../../__tests__/support/package-generations.js";

usePreparedConfigurationHome();

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { revocationRegistry } from "../../plugins/revocation/revocation-registry.js";
import { deferred } from "../../__tests__/support/deferred.js";

const mockedElectron = vi.hoisted(() => ({
  safeStorage: {
    // Removing a preset deletes its secret, which needs the encrypted store.
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => "gnome_libsecret" as const),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(`enc:${value}`)),
    decryptStringAsync: vi.fn(async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString().slice(4) })),
  },
}));

vi.mock("electron", () => ({
  safeStorage: mockedElectron.safeStorage,
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn() },
}));

import { ipcMain } from "electron";
import { hostFrameEvent, isolatedAppFrameEvent } from "../../__tests__/test-helpers.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { readLocalAgentPlugin } from "../../studio/package.js";
import { parseInstalledContentResult } from "../../shared/installed-content.js";
import { MCP_PROTOCOL_VERSION } from "../../mcp/protocol-constants.js";
import { SettingsService } from "../../data/settings-store.js";
import { AuthRedirectCatchers } from "../../main/auth-redirect-catcher.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { bundledCredentialKey } from "../../mcp/bundled-credential.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpOAuthSession } from "../../mcp/mcp-oauth.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../../mcp/plugin-mcp-projection.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { PluginHookTrustStore } from "../../hooks/plugin-hook-projection.js";
import { AgentPluginHookRuntime } from "../../marketplace/content/agent-plugin-hook-runtime.js";
import { AgentPluginMcpRuntime } from "../../marketplace/content/agent-plugin-mcp-runtime.js";
import { ContentLedger, type LedgerEntry } from "../../marketplace/content/ledger.js";
import { ContentStore, stageAgentPluginRecord, type StagedContent } from "../../marketplace/content/store.js";
import { treeDigest } from "../../marketplace/resolve/plugin-ladder.js";
import { installedFontStack } from "../../shared/installed-content.js";
import { marketplaceProviderPresetSecretKey } from "../../shared/marketplace-package-assets.js";
import { AveHomeConfigurationUntrustedError } from "../../shared/ave-home.js";
import * as configurationAccess from "../../shared/ave-home-configuration-access.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { IpcDeps } from "../types.js";
import { createContentActivation, loadInstalledContent, registerMarketplaceContentHandlers, removeAgentPluginData } from "../domains/marketplace-content.js";

const entry = (kind: LedgerEntry["kind"], name: string): LedgerEntry => ({
  kind,
  name,
  version: "1.0.0",
  origin: { sourceId: "acme", sourceOrigin: "custom", commit: "c".repeat(40), packagePath: `x/${name}`, version: "1.0.0", contentSha256: "d".repeat(64), installedAt: "2026-09-23T00:00:00.000Z" },
});

function revokeDuringPreparation(selected: LedgerEntry): void {
  revocationRegistry.replace([{ kind: selected.kind, name: selected.name, sourceId: "acme", versions: selected.version, action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z" }]);
}

const preset = {
  providerId: "harbor-llm",
  label: "Harbor LLM",
  baseUrl: "https://api.harbor.example/v1",
  defaultModel: "harbor-1",
  modelOptions: ["harbor-1"],
  requiresApiKey: true,
};

const connection = {
  connectionId: "harbor-chat",
  label: "Harbor Chat",
  summary: "Talk to Ave from Harbor Chat.",
  pairing: "one-time-code" as const,
  credentials: [{ key: "botToken", label: "Bot token", secret: true }],
};

describe("createContentActivation", () => {
  let userDataPath: string;
  let settingsService: SettingsService;
  let deps: IpcDeps;
  let sent: string[];

  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "ave-content-activation-"));
    settingsService = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    sent = [];
    const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel: string) => sent.push(channel) } };
    deps = {
      settingsService,
      conversationLoop: { refreshProvider: vi.fn() },
      getMainWindow: () => window,
      getAppWindows: () => [window],
    } as unknown as IpcDeps;
  });

  afterEach(async () => {
    await cleanupTmpDir(userDataPath);
  });

  it.each([false, true])("publishes selected MCP diagnostics during deferred connection checks (failure=%s)", async (refuseChecks) => {
    vi.stubEnv("AVE_HOME", userDataPath);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const source = join(userDataPath, "source");
    mkdirSync(join(source, "skills", "review"), { recursive: true });
    mkdirSync(join(source, "server"));
    const name = "mixed-kit";
    const schema = "https://agent-plugins.org/schemas/1.0.0";
    const origin = "https://93.184.216.34";
    const endpoint = (path: string) => ({ type: "streamable-http", url: `${origin}/${path}` });
    const writeManifest = (version?: string) => writeFileSync(join(source, "plugin.json"), JSON.stringify({
      $schema: `${schema}/plugin.schema.json`, name, description: "Review package", ...(version ? { version } : {}),
    }));
    writeManifest();
    writeFileSync(join(source, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review a note\n---\nReview a note.\n");
    writeFileSync(join(source, "server", "entry.mjs"), "process.exit(0)");
    const writeMcp = (mcpServers: Record<string, unknown>) =>
      writeFileSync(join(source, "mcp.json"), JSON.stringify({ $schema: `${schema}/mcp.schema.json`, mcpServers }));
    writeMcp({
      "a invalid": { type: "stdio", command: ["raw-secret-probe"] },
      "b-legacy": { type: "sse", url: `${origin}/legacy?key=raw-secret-probe` },
      "c-cwd": { type: "stdio", command: "node", args: ["./server/entry.mjs"], cwd: "./missing" },
      "d-fails": endpoint("fails"), "e-health": endpoint("health"), "f unchecked": endpoint("unchecked"),
    });
    const calls: string[] = [];
    const fetchProbe: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = JSON.parse(String(init?.body)) as { method: string; id: number };
      calls.push(`${url.pathname}:${body.method}`);
      if (url.pathname === "/fails") return new Response("raw-secret-probe", { status: 500 });
      if (url.pathname !== "/health") throw new Error("Unexpected endpoint");
      const result = body.method === "server/discover"
        ? { supportedVersions: [MCP_PROTOCOL_VERSION], serverInfo: { name: "health", version: "1.0.0" }, capabilities: { tools: {} } }
        : { tools: [{ name: "read", description: "Read a note", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    };
    const registry = new ToolRegistry();
    const policyPath = join(userDataPath, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ version: "1.0", defaultPolicy: "deny", servers: [],
      globalRules: { maxServersTotal: 50, blockedUrlPatterns: [], allowedUrlPatterns: [],
        policyRefreshIntervalMs: 60_000, allowUserApprovedServers: true } }));
    const manager = new McpManager(new McpGovernance(policyPath), registry, fetchProbe,
      join(userDataPath, "mcp-config.json"), undefined, undefined, settingsService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const prepare = manager.prepareBundledGeneration.bind(manager);
    const prepareSpy = vi.spyOn(manager, "prepareBundledGeneration").mockImplementation(async (...args) => {
      if (args[1].length > 0) {
        entered.resolve();
        await release.promise;
        if (refuseChecks) throw new Error("Shared connection check refused");
      }
      return prepare(...args);
    });
    const disconnect = vi.spyOn(McpClient.prototype, "disconnect");
    const skills = vi.fn((_packages: unknown) => () => undefined);
    const hostDeps = { ...deps, mcpManager: manager, pluginBundleLifecycle: wirePackageGenerations(manager),
      skillStore: { setInstalledPackages: vi.fn(), prepareInstalledAgentPlugins: skills } } as unknown as IpcDeps;
    const token = `t${"1".repeat(32)}`;
    const loaded = loadInstalledContent(hostDeps, token, join(userDataPath, "packages"));
    registerMarketplaceContentHandlers(hostDeps, token, () => loaded);
    const handler = vi.mocked(ipcMain.handle).mock.calls.findLast(([channel]) => channel === CHANNELS.marketplaceContent.installed)?.[1];
    if (!handler) throw new Error("Installed content handler is missing");
    const read = async () => parseInstalledContentResult(await handler(hostFrameEvent()));
    try {
      const runtime = await loaded;
      const capture = await readLocalAgentPlugin(source);
      if (!capture.record) throw new Error("Folder capture did not produce a package record");
      const staged = stageAgentPluginRecord(capture.record);
      const consents = ["c-cwd", "d-fails", "e-health"].map(server => {
        const entry = staged.content.components.mcpServers[server];
        if (!entry) throw new Error("Missing fixture server");
        return { name: server, digest: entry.digest };
      });
      expect(await handler(isolatedAppFrameEvent())).toMatchObject({ ok: false, error: "unauthorized-frame" });
      await expect(runtime.store.install(staged, { componentConsents: [{ name: "a invalid", digest: "a".repeat(64) }] })).rejects.toThrow();
      expect(calls).toEqual([]);
      expect(runtime.store.list()).toEqual([]);
      const warn = vi.spyOn(console, "warn");
      onTestFinished(() => warn.mockRestore());
      const installed = await runtime.store.install(staged, { componentConsents: consents });
      const logged = warn.mock.calls.filter(([message]) => String(message).startsWith("[marketplace-content-store]"));
      expect(logged).toEqual([
        ["[marketplace-content-store] Agent plugin MCP discovery refused", {
          packageName: name, severity: "warning", stage: "discovery", subject: "mcp.json#@1", reason: "invalid-server",
        }],
        ["[marketplace-content-store] Agent plugin MCP discovery refused", {
          packageName: name, severity: "warning", stage: "discovery", subject: "mcp.json#b-legacy", reason: "unsupported-transport",
        }],
      ]);
      warn.mockRestore();
      expect(installed.entry.origin.contentSha256).toBe(capture.record.installDigest);
      expect(installed.entry.origin.authoredVersion).toBeNull();
      await entered.promise;
      expect(await read()).toMatchObject({ ok: true, content: { mcpDiagnostics: [
        { reason: "invalid-server" },
        { reason: "unsupported-transport" },
        { reason: "working-directory" },
        { subject: "mcp.json#d-fails", reason: "connection-deferred" },
        { subject: "mcp.json#e-health", reason: "connection-deferred" },
        { subject: "mcp.json#@6", reason: "connection-deferred" },
      ] } });
      expect(calls).toEqual([]);
      release.resolve();
      if (refuseChecks) {
        await vi.waitFor(async () => expect(await read()).toMatchObject({ ok: true, content: { mcpDiagnostics: [
          { reason: "invalid-server" },
          { reason: "unsupported-transport" },
          { reason: "working-directory" },
          { subject: "mcp.json#d-fails", reason: "connection-check-failed" },
          { subject: "mcp.json#e-health", reason: "connection-check-failed" },
          { subject: "mcp.json#@6", reason: "connection-check-failed" },
        ] } }));
        expect(registry.listAll()).toEqual([]);
        expect(calls).toEqual([]);
        return;
      }
      await vi.waitFor(() => expect(registry.listAll()).toHaveLength(1));
      expect(registry.listAll()[0]?.name).toContain("e_health");
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(["/fails:server/discover", "/health:server/discover", "/health:tools/list"]);
      expect(skills.mock.calls.at(-1)?.[0]).toMatchObject([{ content: { components: { skills: [{ name: "review" }] } } }]);
      const result = await read();
      expect(result).toMatchObject({ ok: true, content: { mcpDiagnostics: [
        { reason: "invalid-server", subject: "mcp.json#@1" },
        { reason: "unsupported-transport", subject: "mcp.json#b-legacy" },
        { reason: "working-directory", subject: "mcp.json#c-cwd" },
        { reason: "connection_failed", subject: "mcp.json#d-fails" },
        { reason: "approval-required", subject: "mcp.json#@6" },
      ] } });
      expect(JSON.stringify(result)).not.toContain("raw-secret-probe");
      await runtime.reload();
      expect(await read()).toEqual(result);
      expect(registry.listAll()).toHaveLength(1);

      writeManifest("2.0.0");
      writeMcp({});
      const replacement = await readLocalAgentPlugin(source);
      if (!replacement.record) throw new Error("Replacement capture is missing");
      await runtime.store.install(stageAgentPluginRecord(replacement.record));
      expect(await read()).toMatchObject({ ok: true, content: { mcpDiagnostics: [] } });
      expect(registry.listAll()).toHaveLength(0);
    } finally {
      release.resolve();
      prepareSpy.mockRestore();
      await manager.disconnectAll();
      disconnect.mockRestore();
    }
  });

  it("removes package data and bundled credentials only when explicitly requested", async () => {
    const savedHome = process.env.AVE_HOME;
    process.env.AVE_HOME = join(userDataPath, "isolated-home");
    try {
      const dataDir = await openFeatureNamespace("agent-plugin-data", undefined, { role: "authority" }).childDir("meeting-kit");
      writeFileSync(join(dataDir, "marker"), "retained");
      const key = bundledCredentialKey({ kind: "agent-plugin", name: "meeting-kit" }, "notes");
      await settingsService.setSecret(key, "private-value");
      expect(existsSync(join(dataDir, "marker"))).toBe(true);
      expect(await settingsService.getSecret(key)).toBe("private-value");
      await removeAgentPluginData(settingsService, "meeting-kit", ["notes"], () => true);
      expect(existsSync(dataDir)).toBe(false);
      expect(await settingsService.getSecret(key)).toBeNull();
    } finally {
      if (savedHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = savedHome;
    }
  });

  it("installs and removes a provider preset through the settings preset path", async () => {
    const activation = createContentActivation(deps);
    await activation.activate({ kind: "provider", preset }, entry("provider", "harbor-llm"), null, false);
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([preset]);
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalled();
    expect(sent).toContain("ave:settings:updated");

    await activation.deactivate(entry("provider", "harbor-llm"), null);
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([]);
  });

  it("adds and removes a messaging connection declaration", async () => {
    const activation = createContentActivation(deps);
    await activation.activate({ kind: "messaging-connection", connection }, entry("messaging-connection", "harbor-chat"), null, false);
    expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([connection]);
    await activation.activate({ kind: "messaging-connection", connection: { ...connection, label: "Harbor Chat 2" } }, entry("messaging-connection", "harbor-chat"), entry("messaging-connection", "harbor-chat"), false);
    expect(settingsService.get("marketplace").installedMessagingConnections.map((item) => item.label)).toEqual(["Harbor Chat 2"]);
    await activation.deactivate(entry("messaging-connection", "harbor-chat"), null);
    expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([]);
  });

  it("blocks settings activation for a revoked version from its issuing source", async () => {
    const activation = createContentActivation(deps);
    const selected = entry("messaging-connection", "harbor-chat");
    const beforePublish = vi.fn(async () => {});
    revocationRegistry.replace([{ kind: selected.kind, name: selected.name, sourceId: "acme", versions: "1.0.0", action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z" }]);
    try {
      await expect(activation.activate({ kind: "messaging-connection", connection }, selected, null, false, undefined, [], beforePublish))
        .rejects.toMatchObject({ code: "PACKAGE_REVOKED" });
      expect(beforePublish).not.toHaveBeenCalled();
      expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([]);

      const otherSource = { ...selected, origin: { ...selected.origin, sourceId: "elsewhere" } };
      await activation.activate({ kind: "messaging-connection", connection }, otherSource, null, false, undefined, [], beforePublish);
      expect(beforePublish).toHaveBeenCalledOnce();
      expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([connection]);
    } finally {
      revocationRegistry.resetForTesting();
    }
  });

  it("keeps settings inactive when a feed revokes a package during install preparation", async () => {
    vi.stubEnv("AVE_HOME", userDataPath);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    settingsService = new SettingsService({ userDataPath, encryption: mockedElectron.safeStorage, sealLegacyMarketplace: true });
    const { name, version } = entry("messaging-connection", "harbor-chat");
    const pin = "c".repeat(40);
    const plan = { kind: "messaging-connection", name, version, sourceId: "acme", sourceOrigin: "custom", snapshotCommit: pin, versionCommit: pin, packagePath: `connections/${name}`, minAppVersion: "0.1.0" } as const;
    const files = [{ path: "connection.json", data: Buffer.from(JSON.stringify(connection)), executable: false }];
    const store = await ContentStore.open({
      root: join(userDataPath, "packages"), activation: createContentActivation({ ...deps, settingsService }),
      settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    });
    const { stageSettingsRevision } = ContentLedger.prototype;
    const staging = vi.spyOn(ContentLedger.prototype, "stageSettingsRevision").mockImplementationOnce(async function (this: ContentLedger, candidate, validate) {
      await stageSettingsRevision.call(this, candidate, validate);
      revokeDuringPreparation(candidate);
    });
    try {
      await expect(store.install({ plan, files, contentSha256: treeDigest(files), content: { kind: "messaging-connection", connection }, minAppVersion: "0.1.0", hostProtocol: null }))
        .rejects.toMatchObject({ code: "PACKAGE_REVOKED" });
      expect(store.list()).toEqual([]);
      expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([]);
      expect(sent).toEqual([]);
    } finally {
      staging.mockRestore();
      revocationRegistry.resetForTesting();
    }
  });

  it.each(["darwin", "linux"] as const)("keeps hooks inactive while MCP prepares and after refusal on %s", async (platform) => {
    const platformProperty = Object.getOwnPropertyDescriptor(process, "platform");
    if (!platformProperty) throw new Error("Missing process.platform descriptor");
    const selected = entry("agent-plugin", "team-kit");
    const digest = "a".repeat(64);
    const dataDirForPackage = async () => userDataPath;
    const hookManager = new ScriptHookManager();
    const hooks = new AgentPluginHookRuntime(hookManager, wirePackageGenerations(hookManager), { trust: new PluginHookTrustStore(), dataDirForPackage });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(),
      async () => { throw new Error("Unexpected MCP request"); }, undefined, undefined, undefined, settingsService);
    const mcp = new AgentPluginMcpRuntime(mcpManager, wirePackageGenerations(mcpManager), { dataDirForPackage });
    const preparing = deferred<void>();
    const release = deferred<void>();
    const failure = new Error("MCP preparation failed");
    vi.spyOn(mcpManager, "prepareBundledGeneration").mockImplementationOnce(async () => {
      preparing.resolve();
      await release.promise;
      throw failure;
    });
    Object.defineProperty(process, "platform", { ...platformProperty, value: platform });
    const approval = createContentActivation(deps, mcp, hooks).approveComponents(selected, {
      kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" }, files: [],
      components: {
        skills: [], agents: [], prompts: [], routineTemplates: [],
        hooks: [{ event: "pre", command: [], handlerType: "http", http: { url: "https://hooks.example.test", method: "POST" }, timeoutMs: 1500, digest }],
        mcpServers: { notes: { transport: "http", url: "https://mcp.example.test", digest } },
      },
    }, userDataPath, [{ kind: "hook", index: 0, digest }]);
    try {
      await Promise.race([preparing.promise, approval]);
      expect(hookManager.hooksOfType("pre")).toEqual([]);
      const rejected = expect(approval).rejects.toBe(failure);
      release.resolve();
      await rejected;
      expect(hookManager.hooksOfType("pre")).toEqual([]);
    } finally {
      release.resolve();
      await approval.catch(() => undefined);
      Object.defineProperty(process, "platform", platformProperty);
    }
  });

  it.runIf(process.platform === "win32")("never publishes hooks or MCP when a feed revokes a package during component approval", async () => {
    const selected = entry("agent-plugin", "team-kit");
    const digest = "a".repeat(64);
    const hookManager = new ScriptHookManager();
    const prepareHook = hookManager.preparePluginGeneration.bind(hookManager);
    const publishHook = vi.fn();
    vi.spyOn(hookManager, "preparePluginGeneration").mockImplementation((...args) => {
      const prepared = prepareHook(...args);
      return { ...prepared, publish: () => { publishHook(); prepared.publish(); } };
    });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(),
      async () => { throw new Error("Unexpected MCP request"); }, undefined, undefined, undefined, settingsService);
    const publishMcp = vi.spyOn(mcpManager, "publishBundledGeneration");
    const ready = deferred<void>();
    const release = deferred<void>();
    const prepareMcp = mcpManager.prepareBundledGeneration.bind(mcpManager);
    vi.spyOn(mcpManager, "prepareBundledGeneration").mockImplementationOnce(async (...args) => {
      const prepared = await prepareMcp(...args);
      ready.resolve();
      await release.promise;
      return prepared;
    });
    const dataDirForPackage = async () => userDataPath;
    const hooks = new AgentPluginHookRuntime(hookManager, wirePackageGenerations(hookManager), { trust: new PluginHookTrustStore(), dataDirForPackage });
    const mcp = new AgentPluginMcpRuntime(mcpManager, wirePackageGenerations(mcpManager), { dataDirForPackage });
    const activation = createContentActivation(deps, mcp, hooks);
    const approval = activation.approveComponents(selected, {
      kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" }, files: [],
      components: {
        skills: [], agents: [], prompts: [], routineTemplates: [],
        hooks: [{ event: "pre", command: [], handlerType: "http", http: { url: "https://hooks.example.test", method: "POST" }, timeoutMs: 1500, digest }],
        mcpServers: { notes: { transport: "http", url: "https://mcp.example.test", digest } },
      },
    }, userDataPath, [{ kind: "hook", index: 0, digest }]);
    try {
      await Promise.race([ready.promise, approval]);
      revokeDuringPreparation(selected);
      const rejected = expect(approval).rejects.toMatchObject({ code: "PACKAGE_REVOKED" });
      release.resolve();
      await rejected;
      expect(publishHook).not.toHaveBeenCalled();
      expect(publishMcp).not.toHaveBeenCalled();
      expect(await hooks.approvals(selected.name)).toEqual([]);
      expect(await mcp.approvals(selected.name)).toEqual([]);
    } finally {
      release.resolve();
      revocationRegistry.resetForTesting();
    }
  });

  it.runIf(process.platform === "win32")("preserves the installed generation when staged MCP OAuth becomes stale during component approval", async () => {
    const name = "team-kit";
    const digest = "a".repeat(64);
    const pin = "c".repeat(40);
    const dataDirForPackage = async () => userDataPath;
    const hookManager = new ScriptHookManager();
    const hooks = new AgentPluginHookRuntime(hookManager, wirePackageGenerations(hookManager), { trust: new PluginHookTrustStore(), dataDirForPackage });
    const secrets = {
      getSecret: settingsService.getSecret.bind(settingsService),
      setSecret: settingsService.setSecret.bind(settingsService),
      deleteSecret: settingsService.deleteSecret.bind(settingsService),
      canStoreEncrypted: async () => true,
    };
    const manager = new McpManager(new McpGovernance(), new ToolRegistry(),
      async () => { throw new Error("Unexpected MCP request"); }, join(userDataPath, "mcp.json"), undefined, undefined, settingsService,
      { secrets, redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {} });
    const generations = wirePackageGenerations(manager);
    const mcp = new AgentPluginMcpRuntime(manager, generations, { trust: new PluginMcpTrustStore(), dataDirForPackage });
    const root = join(userDataPath, "packages");
    const store = await ContentStore.open({ root, activation: createContentActivation(deps, mcp, hooks) });
    const stage = (version: string): StagedContent => {
      const files = [{ path: "plugin.json", data: Buffer.from(JSON.stringify({ name, version })), executable: false }];
      return {
        plan: { kind: "agent-plugin", name, version, sourceId: "acme", sourceOrigin: "custom", snapshotCommit: pin, versionCommit: pin, packagePath: `plugins/${name}`, minAppVersion: "0.1.0" },
        files, contentSha256: treeDigest(files), minAppVersion: "0.1.0", hostProtocol: null,
        content: { kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" }, files, components: {
          skills: [], agents: [], prompts: [], routineTemplates: [],
          hooks: [{ event: "pre", command: [], handlerType: "http", http: { url: "https://hooks.example.test", method: "POST" }, timeoutMs: 1500, digest }],
          mcpServers: { notes: { transport: "http", url: "https://mcp.example.test", digest } },
        } },
      };
    };
    const options = { componentConsents: [{ kind: "hook" as const, index: 0, digest }, { name: "notes", digest }] };
    vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    vi.spyOn(McpOAuthSession.prototype, "getStatus").mockReturnValue("authenticated");
    const prepare = manager.prepareBundledGeneration.bind(manager);
    const stale = new Error("Staged OAuth credentials are stale");
    let refuseOAuth = false;
    const preparations = vi.spyOn(manager, "prepareBundledGeneration").mockImplementation(async (owner, projections, trust) => {
      // Supply OAuth at the manager boundary without extending the marketplace manifest schema.
      const oauthProjections = projections.map(({ owner: serverOwner, approvalDigest }) => prepareBundledMcpProjection(
        serverOwner, { transport: "http", url: "https://mcp.example.test", auth: "oauth", oauth: {} }, approvalDigest,
      ));
      const candidate = await prepare(owner, oauthProjections, trust);
      if (refuseOAuth && projections.length > 0) {
        const staged = candidate.records[0]?.stagedOAuth;
        if (!staged) throw new Error("Expected a staged OAuth session");
        vi.spyOn(staged.entry.session, "assertCandidateCurrent").mockImplementation(() => { throw stale; });
      }
      return candidate;
    });
    try {
      const { entry: predecessor } = await store.install(stage("1.0.0"), options);
      expect(preparations.mock.calls[0]?.[1]).toEqual([]);
      const content = stage(predecessor.version).content;
      if (content.kind !== "agent-plugin") throw new Error("Expected an installed agent plugin");
      const dir = store.packageDir(predecessor);
      await mcp.reconnect({ name, version: predecessor.version, generationId: predecessor.origin.contentSha256, dir, content });
      const previous = await preparations.mock.results.at(-1)?.value;
      if (!previous) throw new Error("Expected an installed MCP generation");
      const previousHooks = hookManager.hooksOfType("pre");
      const previousServers = manager.listServers();
      expect(previousHooks).toHaveLength(1);
      expect(previousServers).toHaveLength(1);
      refuseOAuth = true;
      const replacement = stage("2.0.0");
      if (replacement.content.kind !== "agent-plugin") throw new Error("Expected an agent plugin candidate");
      const candidate = { ...predecessor, version: "2.0.0", origin: { ...predecessor.origin, contentSha256: replacement.contentSha256 } };
      await expect(createContentActivation(deps, mcp, hooks).approveComponents(candidate, replacement.content, dir, options.componentConsents)).rejects.toBe(stale);

      expect(hookManager.hooksOfType("pre")).toEqual(previousHooks);
      expect(store.list()).toEqual([predecessor]);
      expect(JSON.parse(readFileSync(join(root, "ledger.json"), "utf8"))).toEqual(process.platform === "win32"
        ? { version: 3, packages: [predecessor], selectionPublication: "write-through" } : { version: 1, packages: [predecessor] });
      expect(manager.listServers()).toEqual(previousServers);
      (await generations.acquireExact(previous.pluginId, previous.generationId)).release();
    } finally {
      await manager.disconnectAll();
      vi.restoreAllMocks();
    }
  });

  it.runIf(process.platform === "win32")("keeps the previous messaging connection when the settings selector write fails", async () => {
    const savedHome = process.env.AVE_HOME;
    process.env.AVE_HOME = userDataPath;
    onTestFinished(() => {
      if (savedHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = savedHome;
    });
    const kind = "messaging-connection";
    const name = connection.connectionId;
    const pin = "c".repeat(40);
    const stage = (version: string, label: string): StagedContent => {
      const declaration = { ...connection, label };
      const files = [{ path: "connection.json", data: Buffer.from(JSON.stringify(declaration)), executable: false }];
      return {
        plan: { kind, name, version, sourceId: "acme", sourceOrigin: "custom", snapshotCommit: pin, versionCommit: pin, packagePath: `connections/${name}`, minAppVersion: "0.1.0" },
        files, contentSha256: treeDigest(files), content: { kind, connection: declaration }, minAppVersion: "0.1.0", hostProtocol: null,
      };
    };
    settingsService = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    const options = {
      root: join(userDataPath, "packages"), activation: createContentActivation({ ...deps, settingsService }),
      settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    };
    const store = await ContentStore.open(options);
    const first = await store.install(stage("1.0.0", connection.label));
    sent.length = 0;
    const save = vi.spyOn(settingsService, "patch").mockRejectedValueOnce(new Error("settings write failed"));
    try {
      await expect(store.install(stage("2.0.0", "Harbor Chat 2"))).rejects.toThrow("settings write failed");
      expect(save).toHaveBeenCalledOnce();
    } finally {
      save.mockRestore();
    }

    const ledgerBeforeReopen = JSON.parse(readFileSync(join(options.root, "ledger.json"), "utf8"));
    const reopened = await ContentStore.open(options);
    const persisted = new SettingsService({ encryption: mockedElectron.safeStorage, userDataPath });
    expect({
      active: settingsService.get("marketplace").installedMessagingConnections,
      persisted: persisted.get("marketplace").installedMessagingConnections,
      notifications: sent,
      liveEntries: store.list(),
      ledgerBeforeReopen,
      reopenedEntries: (await reopened.load()).loaded.map(({ entry }) => entry),
    }).toEqual({
      active: [connection],
      persisted: [connection],
      notifications: [],
      liveEntries: [first.entry],
      ledgerBeforeReopen: { ...(process.platform === "win32"
        ? { version: 3, selectionPublication: "write-through" }
        : { version: 1 }), packages: [],
        settingsRevisions: [first.entry] },
      reopenedEntries: [first.entry],
    });
  });

  it("keeps a normalized retired language inert and resets a removed font", async () => {
    const activation = createContentActivation(deps);
    await settingsService.patch({ appearance: { ...settingsService.get("appearance"), language: "fr" as never, font: { family: installedFontStack("harbor-sans") } } });

    await activation.deactivate(entry("language", "french"), null);
    expect(settingsService.get("appearance").language).toBe("en");

    await activation.deactivate(entry("font", "harbor-sans"), null);
    expect(settingsService.get("appearance").font?.family).toBe("system");
  });

  it("keeps a compiled language selected when the package that overlaid it is removed", async () => {
    const activation = createContentActivation(deps);
    await settingsService.patch({ appearance: { ...settingsService.get("appearance"), language: "ko" } });
    await activation.deactivate(entry("language", "korean"), null);
    expect(settingsService.get("appearance").language).toBe("ko");
  });

  it("preserves bundled vendor settings and credentials during package activation and replacement", async () => {
    const activation = createContentActivation(deps);
    await settingsService.patch({ llm: { vendors: { "azure-foundry": { model: "saved-model", baseUrl: "https://saved.example/v1", enableThinking: false } } } });
    await settingsService.setSecret("llm.apiKey.azure-foundry", "sk-user");
    const before = settingsService.get("llm");
    const vendor = { providerId: "azure-foundry" as const, defaultModel: "gpt-5", baseUrl: "https://gateway.corp.example/foundry" };
    await activation.activate({ kind: "provider", vendor }, entry("provider", "azure-foundry"), null, false);
    await activation.activate({ kind: "provider", vendor }, entry("provider", "azure-foundry"), entry("provider", "azure-foundry"), false);
    await activation.deactivate(entry("provider", "azure-foundry"), null);
    expect(settingsService.get("llm")).toEqual(before);
    expect(await settingsService.getSecret("llm.apiKey.azure-foundry")).toBe("sk-user");
  });

  it("uninstalls an old bundled vendor package without changing its key or settings", async () => {
    const activation = createContentActivation(deps);
    await settingsService.patch({ marketplace: { installedProviderIds: ["groq"] }, llm: { vendors: { groq: { model: "saved-model", baseUrl: "https://saved.example/v1", enableThinking: false } } } });
    await settingsService.setSecret("llm.apiKey.groq", "sk-user");
    const before = settingsService.get("llm");
    await activation.deactivate(entry("provider", "groq"), null);
    expect(await settingsService.getSecret("llm.apiKey.groq")).toBe("sk-user");
    expect(settingsService.get("llm")).toEqual(before);
    expect(settingsService.get("marketplace").installedProviderIds).not.toContain("groq");
  });

  it("does not read a bundled vendor secret while removing its legacy package", async () => {
    const activation = createContentActivation(deps);
    await settingsService.setSecret("llm.apiKey.azure-foundry", "sk-user");
    const read = vi.spyOn(settingsService, "getSecret").mockImplementation(() => {
      throw new Error("keychain changed");
    });
    await expect(activation.deactivate(entry("provider", "azure-foundry"), null)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(await settingsService.getSecret("llm.apiKey.azure-foundry")).toBe("sk-user");
  });

  it("preserves a saved key and its provider when the configuration boundary is untrusted", async () => {
    const activation = createContentActivation(deps);
    await activation.activate({ kind: "provider", preset }, entry("provider", preset.providerId), null, false);
    const key = marketplaceProviderPresetSecretKey(preset.providerId);
    await settingsService.setSecret(key, "sk-user");
    const failure = new AveHomeConfigurationUntrustedError(join(userDataPath, "ave-secrets.json"), "Unverified boundary");
    const read = vi.spyOn(configurationAccess, "readAveHomeConfigurationFile").mockImplementationOnce(() => { throw failure; });
    const remove = vi.spyOn(settingsService, "deleteSecret");
    try {
      await expect(activation.deactivate(entry("provider", preset.providerId), null)).rejects.toBe(failure);
      expect(remove).not.toHaveBeenCalled();
      expect(settingsService.get("marketplace").installedProviderPresets).toContainEqual(preset);
      expect(await settingsService.getSecret(key)).toBe("sk-user");
    } finally {
      read.mockRestore();
      remove.mockRestore();
    }
  });

  it("keeps a third-party preset key and address when saving a move fails", async () => {
    const activation = createContentActivation(deps);
    await activation.activate({ kind: "provider", preset }, entry("provider", preset.providerId), null, false);
    const key = marketplaceProviderPresetSecretKey(preset.providerId);
    await settingsService.setSecret(key, "sk-user");
    const save = vi.spyOn(settingsService as unknown as { saveSettings(): Promise<void> }, "saveSettings").mockRejectedValueOnce(new Error("disk full"));
    await expect(
      activation.activate({ kind: "provider", preset: { ...preset, baseUrl: "https://moved.example/v1" } }, entry("provider", preset.providerId), entry("provider", preset.providerId), false),
    ).rejects.toThrow("disk full");
    save.mockRestore();
    expect(await settingsService.getSecret(key)).toBe("sk-user");
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([preset]);
  });

  it("refuses a first install whose id the settings already hold from another path", async () => {
    const activation = createContentActivation(deps);
    await settingsService.installMarketplaceProviderPreset(preset);
    await expect(activation.activate({ kind: "provider", preset }, entry("provider", "harbor-llm"), null, false)).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
    await activation.activate({ kind: "provider", preset: { ...preset, label: "Harbor LLM 2" } }, entry("provider", "harbor-llm"), entry("provider", "harbor-llm"), false);
    expect(settingsService.get("marketplace").installedProviderPresets.map((item) => item.label)).toEqual(["Harbor LLM 2"]);

    await settingsService.patch({ marketplace: { installedMessagingConnections: [connection] } });
    await expect(activation.activate({ kind: "messaging-connection", connection }, entry("messaging-connection", "harbor-chat"), null, false)).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
    await settingsService.patch({ marketplace: { installedProviderIds: ["azure-foundry"] } });
    await expect(activation.activate({ kind: "provider", vendor: { providerId: "azure-foundry" } }, entry("provider", "azure-foundry"), null, false)).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });

  });

  it("adopts a legacy activation the settings hold without rewriting it, and activates one they do not", async () => {
    const activation = createContentActivation(deps);
    await settingsService.patch({ marketplace: { installedProviderIds: ["azure-foundry"] }, llm: { vendors: { "azure-foundry": { model: "user-model", baseUrl: "https://own.example/foundry" } } } });
    await settingsService.setSecret("llm.apiKey.azure-foundry", "sk-user");
    const vendor = { providerId: "azure-foundry" as const, defaultModel: "gpt-5", baseUrl: "https://gateway.corp.example/foundry" };
    await activation.activate({ kind: "provider", vendor }, entry("provider", "azure-foundry"), null, true);
    expect(settingsService.get("llm").vendors["azure-foundry"]).toMatchObject({ model: "user-model", baseUrl: "https://own.example/foundry" });
    expect(await settingsService.getSecret("llm.apiKey.azure-foundry")).toBe("sk-user");

    await settingsService.installMarketplaceProviderPreset(preset);
    await activation.activate({ kind: "provider", preset: { ...preset, label: "Harbor LLM 2" } }, entry("provider", "harbor-llm"), null, true);
    expect(settingsService.get("marketplace").installedProviderPresets.map((item) => item.label)).toEqual([preset.label]);

    await activation.activate({ kind: "messaging-connection", connection }, entry("messaging-connection", "harbor-chat"), null, true);
    expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([connection]);
  });

  it("refuses a first skill or agent install whose name a user file already defines", async () => {
    const skillStore = { userSkillFile: vi.fn(async (name: string) => (name === "review" ? "/home/u/.ave/skills/review/SKILL.md" : null)) };
    const agentProfileStore = { userProfileFile: vi.fn(async (name: string) => (name === "triage" ? "/home/u/.ave/agents/triage.md" : null)) };
    const activation = createContentActivation({ ...deps, skillStore, agentProfileStore } as unknown as IpcDeps);
    await expect(activation.activate({ kind: "skill", name: "review", description: "Reviews." }, entry("skill", "review"), null, false)).rejects.toMatchObject({
      code: "PACKAGE_ID_CONFLICT",
      message: expect.stringContaining("/home/u/.ave/skills/review/SKILL.md"),
    });
    await expect(activation.activate({ kind: "agent", name: "triage", description: "Triages." }, entry("agent", "triage"), null, false)).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
    await activation.activate({ kind: "skill", name: "summarize", description: "Summarizes." }, entry("skill", "summarize"), null, false);
    await activation.activate({ kind: "skill", name: "review", description: "Reviews." }, entry("skill", "review"), entry("skill", "review"), false);
    expect(skillStore.userSkillFile).toHaveBeenCalledTimes(2);
  });

  it("keeps a provider installed when the provider refresh after the settings write throws", async () => {
    const activation = createContentActivation(deps);
    vi.mocked(deps.conversationLoop.refreshProvider).mockImplementation(() => {
      throw new Error("refresh boom");
    });
    await expect(activation.activate({ kind: "provider", preset }, entry("provider", "harbor-llm"), null, false)).resolves.toEqual({ retired: expect.any(Promise) });
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([preset]);
    await expect(activation.deactivate(entry("provider", "harbor-llm"), null)).resolves.toBeUndefined();
    expect(settingsService.get("marketplace").installedProviderPresets).toEqual([]);
  });

  it("throws when the settings write fails, and only logs a failed broadcast after it landed", async () => {
    const activation = createContentActivation(deps);
    const patch = vi.spyOn(settingsService, "patch").mockRejectedValueOnce(new Error("disk full"));
    await expect(activation.activate({ kind: "messaging-connection", connection }, entry("messaging-connection", "harbor-chat"), null, false)).rejects.toThrow("disk full");
    patch.mockRestore();

    const windows = vi.fn(() => {
      throw new Error("window gone");
    });
    deps.getAppWindows = windows as unknown as IpcDeps["getAppWindows"];
    await expect(activation.activate({ kind: "messaging-connection", connection }, entry("messaging-connection", "harbor-chat"), null, false)).resolves.toEqual({ retired: expect.any(Promise) });
    expect(windows).toHaveBeenCalled();
    expect(settingsService.get("marketplace").installedMessagingConnections).toEqual([connection]);
  });

  it("leaves settings alone when the removed package is not the selected one", async () => {
    const activation = createContentActivation(deps);
    const before = settingsService.getAll();
    await activation.deactivate(entry("font", "harbor"), null);
    expect(settingsService.getAll()).toEqual(before);
    expect(sent).toEqual([]);
  });
});
