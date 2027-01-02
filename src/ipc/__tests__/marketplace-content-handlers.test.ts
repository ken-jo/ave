/** The installed-content IPC (blueprint P3): the `ave-content:` handler is registered with the IPC handlers, before any window loads (a frame binds its scheme loaders when it
 * commits); nothing is loaded until the renderer or an asset request first asks, the load runs once, and a failed load answers "unavailable" (IPC) or 404 (assets) instead of throwing. */
import { holdUntilSettingsRead, settingsWereRead } from "../../data/settings-read-state.js";
import { wirePackageGenerations } from "../../__tests__/support/package-generations.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, () => void>(),
  protocolHandle: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => electron.handlers.set(channel, handler) },
  ipcRenderer: {
    invoke: async (channel: string) => electron.handlers.get(channel)?.({}),
    on: (channel: string, listener: () => void) => electron.listeners.set(channel, listener),
    removeListener: (channel: string) => electron.listeners.delete(channel),
  },
  protocol: { handle: electron.protocolHandle },
}));

vi.mock("../gated.js", () => ({
  auditUnauthorized: vi.fn(),
  UNAUTHORIZED_FRAME: { ok: false, error: "unauthorized" },
  validateHostRendererSender: () => true,
  admitHostRendererSender: () => true,
}));

import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { SettingsService } from "../../data/settings-store.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import * as featureNamespace from "../../main/storage/feature-namespace.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import type { ParsedContent } from "../../marketplace/content/kinds.js";
import { deriveAgentPluginComponents } from "../../marketplace/content/agent-plugin-components.js";
import { ContentLedger, contentLedgerOrigins, installPayloadDir, type MarketplaceContentSelection } from "../../marketplace/content/ledger.js";
import { ContentStore, type StagedContent } from "../../marketplace/content/store.js";
import type { PackagePlan } from "../../marketplace/resolve/descriptor.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../marketplace/sources/policy.js";
import { retainedCommitsFrom } from "../../marketplace/sources/retained.js";
import { folderService } from "../../marketplace/__tests__/fixtures/folder-service.js";
import { FakeVolume, TEST_FOLDER_LIMITS } from "../../marketplace/__tests__/fixtures/folder-fs.js";
import { treeDigest } from "../../marketplace/resolve/plugin-ladder.js";
import { agentPluginComponentDigests } from "../../plugins/contribution-approval-digest.js";
import { buildInstalledContentApiSurface } from "../../preload/installed-content-api-surface.js";
import { revocationRegistry, type RevocationRule } from "../../plugins/revocation/revocation-registry.js";
import * as aveHomeAuthority from "../../shared/ave-home-authority.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createContentActivation, loadInstalledContent, registerMarketplaceContentHandlers } from "../domains/marketplace-content.js";
import { seedableSettingsFile } from "../../__tests__/support/settings-file.js";

const TOKEN = "t0123456789abcdef0123456789abcdef";
/** No installed package here has an MCP server: the runtime only registers its credential source. */
const IDLE_MCP = { registerBundledCredentialSource: () => undefined, hasRetainedAgentPluginOAuth: async () => false };
function agentPluginStoreFixture() {
  const setInstalledAgentPlugins = vi.fn();
  return {
    setInstalledAgentPlugins,
    prepareInstalledAgentPlugins: (packages: unknown) => () => setInstalledAgentPlugins(packages),
  };
}

const content = { fonts: [], routineTemplates: [], broken: [], mcpDiagnostics: [] };
const port = {
  installed: () => content,
  servedFile: () => null,
};
const runtime = (service: typeof port) => ({
  store: { list: () => [], lifecycle: () => [], hasRecoveryHold: () => false, restartEndsPause: () => false } as unknown as ContentStore,
  service,
  reload: async () => {},
  removeAgentPluginData: async () => {},
  componentApprovals: async () => ({ mcpServers: [], hooks: [] }),
  callsInFlight: () => false,
  mcpDiagnostics: () => [],
});
const installedDeps = (templates: unknown[] = [], selection: MarketplaceContentSelection = { status: "verified", selections: {} }) => ({
  pluginBundleLifecycle: { listRoutineTemplates: () => templates },
  settingsService: { getSavedMarketplaceContentSelection: () => selection, deleteUnusedProviderKeys: async () => {}, onChanged: () => () => {} },
} as unknown as IpcDeps);

type SchemeHandler = (request: { url: string; headers: Headers; referrer: string }) => Promise<Response>;
const assetRequest = (url: string) => ({ url, headers: new Headers({ origin: "null" }), referrer: "" });
const schemeHandler = (): SchemeHandler => {
  expect(electron.protocolHandle).toHaveBeenCalledWith("ave-content", expect.any(Function));
  return electron.protocolHandle.mock.calls[0]![1] as SchemeHandler;
};

describe("registerMarketplaceContentHandlers", () => {
  beforeEach(() => {
    electron.handlers.clear();
    electron.protocolHandle.mockClear();
  });

  it("registers the scheme handler up front and loads once, on the first request", async () => {
    const load = vi.fn(async () => runtime(port));
    registerMarketplaceContentHandlers(installedDeps(), TOKEN, load);
    schemeHandler();
    expect(load).not.toHaveBeenCalled();

    const installed = electron.handlers.get(CHANNELS.marketplaceContent.installed)!;
    await expect(installed({})).resolves.toEqual({ ok: true, content });
    await expect(installed({})).resolves.toEqual({ ok: true, content });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("includes active extension routine templates in the installed view", async () => {
    const template = { id: "daily", title: "Daily review", packageName: "sampleportal", version: "1.0.0", sourceKind: "extension" };
    registerMarketplaceContentHandlers(installedDeps([template]), TOKEN, async () => runtime(port));
    await expect(electron.handlers.get(CHANNELS.marketplaceContent.installed)!({})).resolves.toMatchObject({
      ok: true, content: { routineTemplates: [template] },
    });
    expect(content.routineTemplates).toEqual([]);
  });

  it.each([true, false])("projects recovery capabilities through preload (admitted repair: %s)", async (canRepair) => {
    const key = "provider:fixture-router";
    registerMarketplaceContentHandlers(installedDeps(), TOKEN, async () => ({
      ...runtime(port), store: {
        lifecycle: () => [{ state: "withheld-ambiguous", target: { kind: "provider", name: "fixture-router", canRepair } }],
        hasRecoveryHold: () => false, restartEndsPause: () => false,
      } as unknown as ContentStore,
    }));
    await expect(buildInstalledContentApiSurface().installed()).resolves.toEqual({
      ok: true, content: {
        ...content, marketplaceRecoveryPackages: [key],
        ...(canRepair ? { marketplaceRepairPackages: [key] } : {}),
      },
    });
  });

  it("puts no package in doubt and asks for no restart while the settings cannot be read", async () => {
    registerMarketplaceContentHandlers(installedDeps(), TOKEN, async () => ({
      ...runtime(port), store: {
        lifecycle: () => [{ state: "withheld-ambiguous", target: { kind: "provider", name: "fixture-router", canRepair: true } }],
        hasRecoveryHold: () => true, restartEndsPause: () => false,
      } as unknown as ContentStore,
    }));
    holdUntilSettingsRead("/home/example/.ave/config/ave-settings.json");
    try { await expect(buildInstalledContentApiSurface().installed()).resolves.toEqual({ ok: true, content }); }
    finally { settingsWereRead(); }
  });

  it.each([false, true])("projects a namespace hold (beside a named package: %s)", async (named) => {
    registerMarketplaceContentHandlers(installedDeps(), TOKEN, async () => ({
      ...runtime(port), store: {
        lifecycle: () => named ? [{ state: "withheld-ambiguous", target: { kind: "provider", name: "fixture-router", canRepair: false } }] : [],
        hasRecoveryHold: () => true, restartEndsPause: () => false,
      } as unknown as ContentStore,
    }));
    await expect(buildInstalledContentApiSurface().installed()).resolves.toEqual({
      ok: true, content: { ...content, marketplaceRecoveryPackages: named ? ["provider:fixture-router"] : [], marketplaceInventoryHeld: true },
    });
  });

  it("serves an asset request through the same load, even before the renderer asks", async () => {
    const servedFile = vi.fn(() => null);
    const load = vi.fn(async () => runtime({ ...port, servedFile }));
    registerMarketplaceContentHandlers(installedDeps(), TOKEN, load);
    const response = await schemeHandler()(assetRequest(`ave-content://${TOKEN}/font/harbor-serif/files/a.woff2`));
    expect(response.status).toBe(404);
    expect(servedFile).toHaveBeenCalledWith("font", "harbor-serif", "files/a.woff2");
    // Without the launch token the request never reaches the store.
    servedFile.mockClear();
    expect((await schemeHandler()(assetRequest("ave-content://font/harbor-serif/files/a.woff2"))).status).toBe(404);
    expect((await schemeHandler()(assetRequest(`ave-content://t${"f".repeat(32)}/font/harbor-serif/files/a.woff2`))).status).toBe(404);
    expect(servedFile).not.toHaveBeenCalled();
    await electron.handlers.get(CHANNELS.marketplaceContent.installed)!({});
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("answers unavailable when the store cannot be loaded", async () => {
    registerMarketplaceContentHandlers(installedDeps(), TOKEN, async () => {
      throw new Error("ledger unreadable");
    });
    await expect(electron.handlers.get(CHANNELS.marketplaceContent.installed)!({})).resolves.toEqual({ ok: false, error: "installed-content-unavailable" });
    expect((await schemeHandler()(assetRequest(`ave-content://${TOKEN}/font/harbor-serif/files/a.woff2`))).status).toBe(404);
  });
});

function settingsFixture(language = "en"): Pick<SettingsService, "getSavedMarketplaceContentSelection" | "deleteUnusedProviderKeys"> & { get(): { language: string } } {
  return { get: () => ({ language }), getSavedMarketplaceContentSelection: () => ({ status: "verified", selections: {} }), deleteUnusedProviderKeys: async () => {} };
}

describe("loadInstalledContent", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-installed-content-"));
  });
  afterEach(async () => {
    setLocale("en");
    await rm(root, { recursive: true, force: true });
  });

  /** Install `content` from `files` the way the install path does, without a git source. */
  async function install(kind: "skill" | "agent-plugin", name: string, files: Record<string, unknown>, content: ParsedContent, into?: ContentStore, version = "1.0.0", options?: Parameters<ContentStore["install"]>[1]) {
    const list = Object.entries(files).map(([path, value]) => ({ path, data: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) }));
    const plan = { sourceId: "acme", sourceOrigin: "custom", snapshotCommit: "a".repeat(40), versionCommit: "a".repeat(40), packagePath: `${kind}s/${name}`, kind, name, version, minAppVersion: "0.12.0" } as PackagePlan;
    const staged = { plan, files: list, contentSha256: treeDigest(list.map((file) => ({ ...file, executable: false }))), content, minAppVersion: "0.12.0", hostProtocol: null } as StagedContent;
    const store = into ?? (await ContentStore.open({
      root,
      activation: {
        activate: async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
          await beforePublish?.();
          return { retired: Promise.resolve() };
        },
        deactivate: async () => {},
        approveComponents: async () => {},
      },
    }));
    return store.install(staged, options);
  }

  it("does not override the active locale while loading content", async () => {
    setLocale("ko");
    const settingsService = settingsFixture("fr");
    const { service } = await loadInstalledContent({ settingsService, getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps, TOKEN, root);
    expect(service.installed().broken).toEqual([]);
    expect(getLocale()).toBe("ko");
  });

  it.runIf(process.platform === "win32")("requires projection preparation from a present store", async () => {
    const skillStore = { setInstalledPackages: vi.fn(), setInstalledAgentPlugins: vi.fn() };
    const deps = { settingsService: settingsFixture(), skillStore, getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps;
    await expect(loadInstalledContent(deps, TOKEN, root)).rejects.toThrow(/prepareInstalledAgentPlugins/);
    expect(skillStore.setInstalledPackages).not.toHaveBeenCalled();
    expect(skillStore.setInstalledAgentPlugins).not.toHaveBeenCalled();
  });

  it("lists nothing and applies nothing for an empty store", async () => {
    const { service } = await loadInstalledContent({ settingsService: settingsFixture(), getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps, TOKEN, root);
    expect(service.installed()).toEqual({ fonts: [], routineTemplates: [], broken: [] });
  });

  it.each([
    { phase: "initial load", ruleSource: "other-source" },
    { phase: "initial load", ruleSource: "acme" },
    { phase: "feed-triggered reload", ruleSource: "other-source" },
    { phase: "feed-triggered reload", ruleSource: "acme" },
  ])("uses the exact source binding for a $ruleSource revocation on $phase", async ({ phase, ruleSource }) => {
    const { revocationSink } = await import("../domains/git-marketplace.js");
    const rule: RevocationRule = { kind: "skill", name: "review", sourceId: ruleSource, versions: "1.0.0", action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z" };
    const skillStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture() };
    const deps = { settingsService: settingsFixture(), skillStore, getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps;
    const { entry } = await install("skill", "review", { "SKILL.md": "---\nname: review\ndescription: Reviews.\n---\nReview the change.\n" }, { kind: "skill", name: "review", description: "Reviews." });
    expect(entry.origin.sourceId).toBe("acme");

    revocationRegistry.replace(phase === "initial load" ? [rule] : []);
    try {
      const loaded = await loadInstalledContent(deps, TOKEN, root);
      const installedSkills = [{ kind: "skill", name: "review", dir: loaded.store.packageDir(entry) }];
      if (phase === "feed-triggered reload") {
        expect(skillStore.setInstalledPackages).toHaveBeenLastCalledWith(installedSkills);
        await revocationSink(async () => loaded, vi.fn()).apply({ rules: [rule], unreadable: [] });
      }

      expect({
        broken: loaded.service.installed().broken,
        activeSkills: skillStore.setInstalledPackages.mock.lastCall?.[0],
      }).toEqual({
        broken: ruleSource === "acme" ? [{ kind: "skill", name: "review", problem: `revoked by ${ruleSource}: Withdrawn` }] : [],
        activeSkills: ruleSource === "acme" ? [] : installedSkills,
      });
    } finally {
      revocationRegistry.resetForTesting();
    }
  });

  it.each(["verified", "missing"])("reports ownership from %s agent-plugin inventory", async (inventory) => {
    if (inventory === "verified") await writeFile(join(root, "ledger.json"), JSON.stringify({ version: 1, packages: [] }));
    const sources: Array<{ installedPackages(): Promise<ReadonlySet<string> | undefined> }> = [];
    const mcpManager = { ...IDLE_MCP, registerBundledCredentialSource: (_kind: string, source: { installedPackages(): Promise<ReadonlySet<string> | undefined> }) => { sources.push(source); } };
    await loadInstalledContent({ settingsService: settingsFixture(), getAppWindows: () => [], mcpManager, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps, TOKEN, root);
    expect(sources).toHaveLength(1);
    expect(await sources[0]!.installedPackages()).toEqual(
      inventory === "missing" ? undefined : new Set(),
    );
  });

  it.each(["language", "theme"])("projects the installed agent plugin with a retired %s ledger entry", async (kind) => {
    const files = { "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "writer-plugin", version: "1.0.0", description: "Writing tools" }) };
    const bytes = Object.entries(files).map(([path, data]) => ({ path, data: Buffer.from(data) }));
    await install("agent-plugin", "writer-plugin", files, { kind: "agent-plugin", components: deriveAgentPluginComponents(bytes), files: bytes });
    const ledger = await ContentLedger.open(join(root, "ledger.json"));
    // Released ledger kinds are read from disk, never offered as current install plans.
    const entry = ledger.list()[0]!;
    const legacy = { ...entry, kind, name: "retired", origin: { ...entry.origin,
      sourceId: "acme", sourceOrigin: "custom", commit: "a".repeat(40), installId: undefined, payloadDir: undefined, consent: undefined } };
    const path = join(root, "ledger.json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    saved.packages.push(legacy);
    await writeFile(path, JSON.stringify(saved));
    const register = vi.fn();
    const skillStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture() };
    const { service } = await loadInstalledContent({ settingsService: settingsFixture(), skillStore, getAppWindows: () => [],
      mcpManager: { ...IDLE_MCP, registerBundledCredentialSource: register }, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps, TOKEN, root);
    expect(service.installed().broken).toEqual([]);
    expect(skillStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([expect.objectContaining({ name: "writer-plugin" })]);
    expect(register).toHaveBeenCalledTimes(1);
    // Credential collection requires durable inventory even when the plugin can be projected.
    expect(await register.mock.calls[0]![1].installedPackages()).toEqual(new Set(["writer-plugin"]));
  });

  it("hands installed skills and agents to their stores, and reload applies an install made after load", async () => {
    const skillStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture(), userSkillFile: async () => null };
    const agentProfileStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture() };
    const deps = { settingsService: settingsFixture(), skillStore, agentProfileStore, getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps;
    const loaded = await loadInstalledContent(deps, TOKEN, root);
    expect(skillStore.setInstalledPackages).toHaveBeenLastCalledWith([]);
    expect(agentProfileStore.setInstalledPackages).toHaveBeenLastCalledWith([]);
    expect(skillStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([]);
    expect(agentProfileStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([]);

    await install("skill", "review", { "SKILL.md": "---\nname: review\ndescription: Reviews.\n---\nReview the change.\n" }, { kind: "skill", name: "review", description: "Reviews." }, loaded.store);
    await loaded.reload();
    expect(skillStore.setInstalledPackages).toHaveBeenLastCalledWith([{ kind: "skill", name: "review", dir: expect.stringContaining("review") }]);
    expect(agentProfileStore.setInstalledPackages).toHaveBeenLastCalledWith([]);
  });

  it.runIf(process.platform === "win32").each(["replacement", "first install"])("keeps the committed skill projection when the selector refuses a %s", async (scenario) => {
    const skillStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture(), userSkillFile: async () => null };
    const deps = { settingsService: settingsFixture(), skillStore, getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps;
    const { store, reload } = await loadInstalledContent(deps, TOKEN, root);
    const installSkill = (version: string, description: string) => install("skill", "review", {
      "SKILL.md": `---\nname: review\ndescription: ${description}\n---\nReview the change.\n`,
    }, { kind: "skill", name: "review", description }, store, version);
    if (scenario === "replacement") await installSkill("1.0.0", "Committed instructions.");
    await reload();
    const committed = store.list();
    const projected = committed.map((entry) => ({ kind: entry.kind, name: entry.name, dir: store.packageDir(entry) }));
    expect(skillStore.setInstalledPackages).toHaveBeenLastCalledWith(projected);

    const ledgerPath = join(root, "ledger.json");
    const saved = committed.length ? await readFile(ledgerPath, "utf8") : undefined;
    const write = featureNamespace.writeAuthorityFileAtomicAtPath;
    const obstruction = new Error("ledger write obstructed");
    const refused = vi.fn();
    const obstructWrites = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementation(async (path, bytes, selection) => {
      if (path === ledgerPath && selection) {
        refused();
        throw obstruction;
      }
      await write(path, bytes, selection);
    });
    try {
      await expect(installSkill("2.0.0", "Uncommitted instructions.")).rejects.toBe(obstruction);
      expect(refused).toHaveBeenCalledTimes(1);
    } finally {
      obstructWrites.mockRestore();
    }

    await reload();
    expect(skillStore.setInstalledPackages).toHaveBeenLastCalledWith(projected);
    expect((await store.load()).loaded.map(({ entry }) => entry)).toEqual(committed);
    expect(store.list()).toEqual(committed);
    expect(store.installed("skill", "review")?.version ?? null).toBe(committed[0]?.version ?? null);
    if (saved !== undefined) await expect(readFile(ledgerPath, "utf8")).resolves.toBe(saved);
    else await expect(readFile(ledgerPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(process.platform === "win32" ? ["ordinary install", "refused replacement"] : ["ordinary install"])("keeps a revoked agent plugin inactive after reload and approval (%s)", async (scenario) => {
    const settingsService = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption });
    vi.spyOn(settingsService, "getSecret").mockResolvedValue(null);
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settingsService);
    const scriptHookManager = new ScriptHookManager();
    const deps = { settingsService, mcpManager, scriptHookManager, pluginBundleLifecycle: wirePackageGenerations(mcpManager, scriptHookManager), getAppWindows: () => [] } as unknown as IpcDeps;
    const name = "review-plugin";
    const ledgerPath = join(root, "ledger.json");
    const installPlugin = (store: ContentStore, version: string) => {
      const files = {
        "plugin.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name, version, description: "Review tools" },
        "mcp.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { notes: { type: "streamable-http", url: "https://notes.example.test/mcp" } } },
        "ai.agent-connector.ave/hooks.json": { version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "http", url: "https://hooks.example.test/check" }] }] } },
      };
      const bytes = Object.entries(files).map(([path, value]) => ({ path, data: Buffer.from(JSON.stringify(value)) }));
      const components = deriveAgentPluginComponents(bytes);
      return install("agent-plugin", name, files, { kind: "agent-plugin", components, files: bytes }, store, version);
    };

    revocationRegistry.replace([]);
    try {
      const { store, service, reload, componentApprovals } = await loadInstalledContent(deps, TOKEN, root);
      const { entry } = await installPlugin(store, "1.0.0");
      const active = await componentApprovals(name);
      expect(active.hooks).toHaveLength(1);
      expect(active.mcpServers).toHaveLength(1);
      if (scenario === "refused replacement") {
        const write = featureNamespace.writeAuthorityFileAtomicAtPath;
        const obstruction = new Error("ledger write obstructed");
        const obstructWrites = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementation(async (path, bytes, selection) => {
          if (path === ledgerPath && selection) throw obstruction;
          await write(path, bytes, selection);
        });
        try {
          await expect(installPlugin(store, "2.0.0")).rejects.toBe(obstruction);
        } finally {
          obstructWrites.mockRestore();
        }
      }
      const ledger = await readFile(ledgerPath, "utf8");
      if (scenario === "refused replacement") {
        expect(JSON.parse(ledger)).toEqual({ version: 3, packages: [entry], selectionPublication: "write-through" });
      }

      const [loaded] = (await store.load()).loaded;
      expect(loaded?.entry).toEqual(entry);
      if (loaded?.content.kind !== "agent-plugin") throw new Error("Expected the installed agent plugin");
      const { components, files } = loaded.content;
      const digests = agentPluginComponentDigests(components, files);
      const [hook] = components.hooks;
      const [hookApproval] = digests.hooks;
      const server = components.mcpServers.notes;
      const serverApproval = digests.mcpServers.notes;
      const installId = entry.origin.installId;
      assert(hook && hookApproval && server && serverApproval && installId, "Expected a reviewable installed generation");
      revocationRegistry.replace([{ kind: "agent-plugin", name, sourceId: "acme", versions: "1.0.0", action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z" }]);
      await reload();
      expect(service.installed().broken).toEqual([{ kind: "agent-plugin", name, problem: "revoked by acme: Withdrawn" }]);
      expect(await componentApprovals(name)).toEqual({ hooks: [], mcpServers: [] });
      expect(scriptHookManager.size()).toBe(0);

      await expect(store.approveComponents(name, installId, [
        { kind: "hook", index: 0, digest: hook.digest, approvalDigest: hookApproval },
        { name: "notes", digest: server.digest, approvalDigest: serverApproval },
      ])).rejects.toMatchObject({ code: "PACKAGE_REVOKED" });
      expect(await componentApprovals(name)).toEqual({ hooks: [], mcpServers: [] });
      expect(scriptHookManager.size()).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(await readFile(ledgerPath, "utf8")).toBe(ledger);
    } finally {
      revocationRegistry.resetForTesting();
    }
  });

  it("keeps an agent plugin's command hook approved from the installation on, until the hook changes", async () => {
    const settingsService = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption });
    const start = async () => {
      const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), vi.fn(), undefined, undefined, undefined, settingsService);
      const scriptHookManager = new ScriptHookManager();
      const deps = { settingsService, mcpManager, scriptHookManager, pluginBundleLifecycle: wirePackageGenerations(mcpManager, scriptHookManager), getAppWindows: () => [] } as unknown as IpcDeps;
      const loaded = await loadInstalledContent(deps, TOKEN, root);
      return { ...loaded, started: () => scriptHookManager.hooksOfType("pre").length };
    };
    const name = "command-hook-plugin";
    const installPlugin = async (store: ContentStore, version: string, script: string, ticked = false) => {
      const files = {
        "plugin.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name, version, description: "Review tools" },
        "server/hook.cjs": script,
        "ai.agent-connector.ave/hooks.json": { version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/hook.cjs"] }] }] } },
      };
      const bytes = Object.entries(files).map(([path, value]) => ({ path, data: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) }));
      const components = deriveAgentPluginComponents(bytes);
      const [hook] = components.hooks;
      assert(hook, "Expected a command hook");
      const { entry } = await install("agent-plugin", name, files, { kind: "agent-plugin", components, files: bytes }, store, version,
        ticked ? { componentConsents: [{ kind: "hook", index: 0, digest: hook.digest }] } : undefined);
      return { entry, hook };
    };

    const first = await start();
    await installPlugin(first.store, "1.0.0", "process.exit(0);", true);
    expect(first.started()).toBe(1);
    const restarted = await start();
    await restarted.reload();
    expect(restarted.started()).toBe(1);
    await installPlugin(restarted.store, "1.1.0", "process.exit(0);");
    expect(restarted.started()).toBe(1);

    const { entry, hook } = await installPlugin(restarted.store, "1.2.0", "process.exit(1);");
    expect(restarted.started()).toBe(0);
    const [waiting] = (await restarted.componentApprovals(name)).hooks;
    assert(waiting && entry.origin.installId, "Expected a hook that waits for its approval");
    await restarted.store.approveComponents(name, entry.origin.installId, [{ kind: "hook", index: 0, digest: hook.digest, approvalDigest: waiting.approvalDigest }]);
    expect(restarted.started()).toBe(1);
  });

  it("publishes verified agent plugin instructions on reload and removes them on uninstall", async () => {
    const skillStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture() };
    const agentProfileStore = { setInstalledPackages: vi.fn(), ...agentPluginStoreFixture() };
    const personaPromptStore = agentPluginStoreFixture();
    const deps = { settingsService: settingsFixture(), skillStore, agentProfileStore, personaPromptStore, getAppWindows: () => [], mcpManager: IDLE_MCP, pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps;
    const loaded = await loadInstalledContent(deps, TOKEN, root);
    const files = {
      "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "writer-plugin", version: "1.0.0", description: "Writing tools" }),
      "skills/draft/SKILL.md": "---\nname: draft\ndescription: Draft text\n---\nDraft the text.",
      "ai.agent-connector.ave/agents/review/AGENTS.md": "---\nname: review\ndescription: Review text\n---\nReview the text.",
    };
    const bytes = Object.entries(files).map(([path, value]) => ({ path, data: Buffer.from(value) }));
    const components = deriveAgentPluginComponents(bytes);
    const { entry } = await install("agent-plugin", "writer-plugin", files, { kind: "agent-plugin", components, files: bytes }, loaded.store);
    await loaded.reload();
    expect(skillStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([
      expect.objectContaining({ name: "writer-plugin", version: "1.0.0", content: expect.objectContaining({ components }) }),
    ]);
    expect(agentProfileStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([
      expect.objectContaining({ name: "writer-plugin" }),
    ]);
    expect(personaPromptStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([
      expect.objectContaining({ name: "writer-plugin" }),
    ]);
    const payloadDir = loaded.store.packageDir(entry);
    await expect(access(payloadDir)).resolves.toBeUndefined();
    await loaded.store.uninstall("agent-plugin", "writer-plugin", EMPTY_MARKETPLACE_POLICY);
    // Windows keeps retired payloads until ledger selection can prove durability.
    if (process.platform === "win32") await expect(access(payloadDir)).resolves.toBeUndefined();
    else await vi.waitFor(() => expect(access(payloadDir)).rejects.toHaveProperty("code", "ENOENT"));
    await loaded.reload();
    expect(skillStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([]);
    expect(agentProfileStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([]);
    expect(personaPromptStore.setInstalledAgentPlugins).toHaveBeenLastCalledWith([]);
  });
});

vi.mock("../../shared/windows-path-facts.js", async (original) =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));

const journalRefusalCases = [1, 2].flatMap((version) => (["reinstall", "uninstall"] as const).map((action) => ({ version, action })));
it.each(journalRefusalCases)("refuses v$version journal $action before selection and preserves retained snapshots and IPC rows", async ({ version, action }) => {
  const root = mkdtempSync(join(tmpdir(), "ave-review-"));
  const packages = join(root, "packages");
  const profile = join(root, "profile");
  const options = { userDataPath: profile, encryption: unavailableSecretEncryption };
  const connection = { connectionId: "fixture-chat", label: "Fixture", summary: "Messaging fixture", pairing: "one-time-code" as const,
    credentials: [{ key: "token", label: "Token", secret: true }] };
  const connectionFile = { path: "connection.json", data: Buffer.from(JSON.stringify(connection)), executable: false };
  const files = [connectionFile];
  const staged: StagedContent = {
    plan: { kind: "messaging-connection", name: connection.connectionId, version: "1.0.0", sourceId: "fixture",
      sourceOrigin: "custom", snapshotCommit: "a".repeat(40), versionCommit: "a".repeat(40), packagePath: "packages/fixture-chat",
      minAppVersion: "0.12.0" },
    content: { kind: "messaging-connection", connection }, files, contentSha256: treeDigest(files),
    minAppVersion: "0.12.0", hostProtocol: null,
  };
  const store = await ContentStore.open({ root: packages, activation: {
    activate: async () => ({ retired: Promise.resolve() }), deactivate: async () => {}, approveComponents: async () => {},
  } });
  const { entry: previous } = await store.install(staged);
  const installId = randomUUID();
  const { kind, name } = previous;
  const candidate = { ...previous, origin: { ...previous.origin, commit: "b".repeat(40), installId, payloadDir: installPayloadDir(kind, name, installId) } };
  await cp(store.packageDir(previous), store.packageDir(candidate), { recursive: true });
  const ledgerPath = join(packages, "ledger.json");
  const journal = JSON.stringify({ version, packages: [candidate], pendingInstall: { installId, previous } });
  await writeFile(ledgerPath, journal);
  await mkdir(profile);
  vi.stubEnv("AVE_HOME", root);
  const path = seedableSettingsFile();
  const original = JSON.stringify({
    appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
    marketplace: { installedMessagingConnections: [connection] },
  });
  await writeFile(path, original);
  const replacement = { ...connection, label: "Replacement" };
  const replacementFiles = [{ ...connectionFile, data: Buffer.from(JSON.stringify(replacement)) }];
  const update: StagedContent = {
    ...staged,
    plan: { ...staged.plan, version: "2.0.0" },
    content: { kind: "messaging-connection", connection: replacement },
    files: replacementFiles,
    contentSha256: treeDigest(replacementFiles),
  };
  const key = `${kind}:${name}`;

  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    const makeSettings = () => new SettingsService(options);
    const open = (settings: InstanceType<typeof SettingsService>) => ContentStore.open({ root: packages,
      activation: createContentActivation({ settingsService: settings, getMainWindow: () => null } as Parameters<typeof createContentActivation>[0]),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });

    const settings = makeSettings();
    const pending = await open(settings);
    const savedBeforeAttempt = await readFile(path, "utf8");
    let listedStore = pending;

    const preload = buildInstalledContentApiSurface();
    const refreshed: ReturnType<typeof preload.installed>[] = [];
    const send = vi.fn((channel: string) => electron.listeners.get(channel)?.());
    const getMainWindow = () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } });
    registerMarketplaceContentHandlers({ ...installedDeps(), settingsService: settings, getMainWindow } as unknown as IpcDeps,
      TOKEN, async () => ({ ...runtime(port), store: listedStore }));

    const retained = retainedCommitsFrom([contentLedgerOrigins(ledgerPath, () => settings.getSavedMarketplaceContentSelection(), "retained")]);
    const expectHeld = async (service = settings, store = pending) => {
      listedStore = store;
      expect(store.list()).toEqual([]);
      expect(store.lifecycle()).toMatchObject([{ state: "withheld-ambiguous", target: { kind, name } }]);
      const installed = await preload.installed();
      expect(installed.ok).toBe(true);
      if (!installed.ok) throw new Error("Expected the installed-content view");
      expect(installed.content.marketplaceRecoveryPackages).toContain(key);
      for (const view of [service.get("marketplace"), service.getSaved("marketplace"), service.getAll().marketplace]) {
        expect(view.installedMessagingConnections).toEqual([]);
        expect(view.contentSelections?.[key]).toBeUndefined();
      }
      expect(service.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified" });
      expect(await contentLedgerOrigins(ledgerPath, () => service.getSavedMarketplaceContentSelection())()).toEqual([]);
      expect(await retained("fixture")).toEqual(new Set(["a".repeat(40), "b".repeat(40)]));
    };
    await expectHeld();
    const writer = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath");
    const replace = vi.spyOn(aveHomeAuthority, "replaceAveHomeAuthorityFileIf");
    const unsubscribe = preload.onChanged(() => { refreshed.push(preload.installed()); });
    try {
      if (action === "reinstall") {
        await expect(pending.install(update)).rejects.toThrow("Content recovery requires an admitted repair");
      } else {
        writer.mockRejectedValueOnce(new Error("Repair stage refused"));
        await expect(pending.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("Repair stage refused");
      }
      expect(writer).toHaveBeenCalledTimes(action === "uninstall" ? 1 : 0);
      expect(replace).toHaveBeenCalledTimes(action === "uninstall" ? 1 : 0);
      expect(send).not.toHaveBeenCalled();
      expect(refreshed).toEqual([]);
      await expectHeld();
      expect(await readFile(ledgerPath, "utf8")).toBe(journal);
      expect(await readFile(path, "utf8")).toBe(savedBeforeAttempt);
      const protectedKeys = join(packages, "recovery-identities.json");
      if (action === "uninstall") expect(JSON.parse(await readFile(protectedKeys, "utf8"))).toEqual({ version: 1, keys: [key] });
      else await expect(access(protectedKeys)).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      unsubscribe();
      writer.mockRestore();
      replace.mockRestore();
    }

    const volume = new FakeVolume("linux");
    const harness = await folderService({ root, folders: { fs: volume, platform: volume.platform, limits: TEST_FOLDER_LIMITS },
      retainedCommits: retained });
    try {
      const snapshots = join(root, "marketplaces", "fixture", "snapshots");
      await mkdir(snapshots, { recursive: true });
      const historical = ["a", "b"].map((letter) => join(snapshots, `${letter.repeat(40)}.json`));
      const unreferenced = join(snapshots, `${"e".repeat(40)}.json`);
      const pin = "c".repeat(40);
      await Promise.all([...historical, unreferenced, join(snapshots, `${pin}.json`)].map((snapshot) => writeFile(snapshot, "{}")));
      await writeFile(join(snapshots, "..", "state.json"), JSON.stringify({ pinnedCommit: pin, enabled: true }));
      // biome-ignore lint/complexity/useLiteralKeys: Exercise the source sync keep set with independently chosen pins.
      await harness.syncer["prune"]("fixture", pin, "d".repeat(40));
      for (const snapshot of historical) expect(await readFile(snapshot, "utf8")).toBe("{}");
      await expect(access(unreferenced)).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      await harness.service.close();
    }
    expect(await pending.load()).toEqual({ loaded: [], broken: [] });
    expect(await pending.sweep()).toEqual([]);
    expect(await readFile(join(store.packageDir(previous), "connection.json"))).toEqual(connectionFile.data);
    expect(await readFile(join(store.packageDir(candidate), "connection.json"))).toEqual(connectionFile.data);
    const restartedSettings = makeSettings();
    await expectHeld(restartedSettings, await open(restartedSettings));
    expect(await readFile(ledgerPath, "utf8")).toBe(journal);
  } finally {
    platform.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }
});
