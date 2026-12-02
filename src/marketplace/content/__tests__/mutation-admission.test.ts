import { useConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { mkdtemp, readdir, rm } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import * as filesystem from "node:fs";
import { chmodSync, existsSync, promises as fs, readFileSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createElement } from "react";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { migrateAveHomeConfiguration } from "../../../shared/ave-home-configuration.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../../../shared/ave-home-trust.js";
import * as homeTrust from "../../../shared/ave-home-trust.js";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import { hasMarketplaceInstallInFlight } from "../../app/install-lifecycle.js";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService, settingsFilePath, type AppSettings } from "../../../data/settings-store.js";
import * as settingsNormalization from "../../../data/settings-normalization.js";
import { LlmProviderSettingsError } from "../../../shared/custom-provider.js";
import { buildProvider } from "../../../engine/turn/provider.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as aveHome from "../../../shared/ave-home.js";
import { bindAveHomeAuthority, publishAveHomeAuthority } from "../../../shared/ave-home-authority.js";
import * as homeAuthority from "../../../shared/ave-home-authority.js";
import * as windowsPathFacts from "../../../shared/windows-path-facts.js";
import { createContentActivation, loadInstalledContent, registerMarketplaceContentHandlers } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { buildInstalledContentApiSurface } from "../../../preload/installed-content-api-surface.js";
import { ensureInstalledContent, resetInstalledContentForTests, useInstalledContent } from "../../../ui/renderer/installed-content.js";
import { treeDigest } from "../../resolve/plugin-ladder.js";
import { writeAuthorityFileAtomicAtPath, writeFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import * as featureNamespace from "../../../main/storage/feature-namespace.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { AuthRedirectCatchers } from "../../../main/auth-redirect-catcher.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { AgentPluginHookRuntime } from "../agent-plugin-hook-runtime.js";
import { AgentPluginMcpRuntime } from "../agent-plugin-mcp-runtime.js";
import { InstalledContentService } from "../service.js";
import { boundBundledCredential, bundledConfigId, bundledCredentialDeclaration, bundledCredentialKey } from "../../../mcp/bundled-credential.js";

import { revocationRegistry } from "../../../plugins/revocation/revocation-registry.js";

const { ContentStore, stageLocalAgentPlugin } = storeModule;
const { ContentLedger } = ledgerModule;

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:fs", { spy: true });
const ipc = vi.hoisted(() => new Map<string, (event: unknown) => unknown>());
const rendererEvents = vi.hoisted(() => new Map<string, Set<(event: unknown, payload: unknown) => void>>());
vi.mock("electron", async (importOriginal) => ({
  ...await importOriginal<typeof import("electron")>(),
  ipcMain: { handle: (channel: string, handler: (event: unknown) => unknown) => ipc.set(channel, handler) },
  ipcRenderer: {
    invoke: async (channel: string) => ipc.get(channel)?.({ senderFrame: { url: "file:///fixture.html" } }),
    on(channel: string, listener: (event: unknown, payload: unknown) => void) {
      let listeners = rendererEvents.get(channel);
      if (!listeners) {
        listeners = new Set();
        rendererEvents.set(channel, listeners);
      }
      listeners.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
      rendererEvents.get(channel)?.delete(listener),
  },
  protocol: { handle: vi.fn() },
}));

function RecoveryPackages() {
  return createElement("output", null, JSON.stringify(useInstalledContent().marketplaceRecoveryPackages));
}

function members(type: { prototype: object }, instance: object): string[] {
  return [...Object.getOwnPropertyNames(type), ...Object.getOwnPropertyNames(type.prototype), ...Object.getOwnPropertyNames(instance)]
    .filter((name) => !["length", "name", "prototype", "constructor"].includes(name)).sort();
}

const STORE_INTERNALS = ["queue", "options", "ledger", "serialize", "mutate", "removeWhenRetired", "assertClaimFree", "loadOne", "prepareProjection", "assertSettingsSelectionAvailable"];
const LEDGER_INTERNALS = ["path", "entries", "write", "pendingReview", "reloadIfPending", "pendingInstall", "pendingCandidate", "assertNoPendingInstall", "assertSettingsSelectionCurrent", "selections", "settingsRevisions", "legacySettings", "missing"];
const SETTINGS_OBSERVERS = ["getAll", "get", "getSaved", "getSavedSkillMemoryGeneration", "getProviderConfigRevision", "getSecretGeneration", "isSecretIdentityUsable",
  "onLeaseStateChanged", "onChanged", "getPluginConfig", "getSecret", "getEncryptedSecret", "hasStoredSecret", "isSecretStorageEncrypted",
  "loadedMainLayout", "getSettingsFilePath", "getSavedMarketplaceContentSelection", "assertMarketplaceContentSelectionChange", "marketplaceProviderCredentialRevision"];
const SETTINGS_OTHER_WRITES = ["migrateSecrets", "deleteRetiredLlmVendorApiKeys",
  "replaceLlm", "setPluginConfig", "deletePluginConfig", "setSecret", "deleteSecret", "deletePluginSecrets"];
const SETTINGS_INTERNALS = ["changeListeners", "savedSkillMemoryGeneration", "notifySavedChange", "providerConfigRevision", "secretGenerations", "observedSecretFingerprint",
  "observedSecretMutation", "secretMutationRegressed", "leaseStateListeners", "readSecretFingerprint", "identityFingerprint",
  "notifyLeaseState", "providerConfigChanged", "secretStateChanged", "secretStatesChanged", "settingsPath", "secretsPath",
  "secretStore", "settings", "saved", "unsaved", "saving", "withheldSecretKeys", "restoringSecretKeys", "invalidatingSecretKeys",
  "reenteredSecretKeys", "writtenReentries", "patchSettings", "replaceMarketplaceProviderPresets", "commitPresetKeyInvalidation",
  "deleteMarketplaceProviderPresetSecretsAtomically", "enteredForApplied", "deleteMarketplaceProviderPresetSecrets",
  "isRetiredLlmCredential", "providerContentCredentialKey", "pendingMarketplaceContent", "visibleMarketplace", "preservePendingMarketplaceContent", "isMarketplaceSelectionUnavailable", "assertSavedSettingsReadable", "assertMarketplaceContentRecovered", "secretReadable", "deleteWithheldSecrets", "loadSettings", "commit", "drain", "applyAdmittedWrites", "saveSettings", "mainLayoutAsLoaded", "marketplaceSelection", "contentRepair", "settingsRecovery", "settingsRecoverySourceMatches"];

const PROVIDER_PRESET = {
  providerId: "fixture-router", label: "Fixture Router", baseUrl: "https://router.example.test/v1",
  defaultModel: "fixture", modelOptions: ["fixture"], requiresApiKey: true,
};

function stagedProvider(preset = PROVIDER_PRESET, version = "1.0.0", commit = "a"): storeModule.StagedContent {
  const files = [{ path: "provider.json", data: Buffer.from(JSON.stringify(preset)), executable: false }];
  return {
    plan: { kind: "provider", name: preset.providerId, version, sourceId: "fixture", sourceOrigin: "custom",
      snapshotCommit: commit.repeat(40), packagePath: `providers/${preset.providerId}` } as storeModule.StagedContent["plan"],
    content: { kind: "provider", preset }, files, contentSha256: treeDigest(files), minAppVersion: null, hostProtocol: null,
  };
}

function stagedMessaging(version = "1.0.0", commit = "a", connectionId = "fixture-chat"): storeModule.StagedContent {
  const connection = { connectionId, label: `Fixture ${version}`, summary: "Messaging fixture", pairing: "one-time-code" as const,
    credentials: [{ key: "token", label: "Token", secret: true }] };
  const files = [{ path: "connection.json", data: Buffer.from(JSON.stringify(connection)), executable: false }];
  return {
    plan: { kind: "messaging-connection", name: connectionId, version, sourceId: "fixture", sourceOrigin: "custom",
      snapshotCommit: commit.repeat(40), packagePath: "messaging/fixture-chat" } as storeModule.StagedContent["plan"],
    content: { kind: "messaging-connection", connection }, files, contentSha256: treeDigest(files), minAppVersion: null, hostProtocol: null,
  };
}

function settingsMutators(service: SettingsService): Record<string, () => Promise<unknown>> {
  const marketplace = { ...service.get("marketplace"), installedProviderPresets: [] };
  return {
    installMarketplaceProviderPreset: () => service.installMarketplaceProviderPreset({ ...PROVIDER_PRESET, label: "Updated Router" }),
    uninstallMarketplaceProviderPreset: () => service.uninstallMarketplaceProviderPreset(PROVIDER_PRESET.providerId),
    set: () => service.set("marketplace", marketplace),
    patch: () => service.patch({ marketplace }),
  };
}

describe("installed content mutation admission", () => {
  it("requires selector and projection methods on present content dependencies", () => {
    const git = readFileSync(new URL("../../../ipc/domains/git-marketplace.ts", import.meta.url), "utf8");
    const content = readFileSync(new URL("../../../ipc/domains/marketplace-content.ts", import.meta.url), "utf8");
    expect(git).toContain("getSavedMarketplaceContentSelection()");
    expect(content).toContain("getSavedMarketplaceContentSelection()");
    expect(git).not.toMatch(/getSaved\?\./);
    expect(content).not.toMatch(/(?:getSaved|prepareInstalledAgentPlugins)\?\./);
  });
  let root: string;
  let fixtureRoot: string;
  let store: storeModule.ContentStore;
  const activation = { activate: vi.fn<storeModule.ContentActivation["activate"]>(async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
    await beforePublish?.();
    return { retired: Promise.resolve() };
  }),
    deactivate: vi.fn(async () => undefined), approveComponents: vi.fn(async () => undefined) };
  const staged = () => stageLocalAgentPlugin([
    { path: "plugin.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "team-kit", version: "1.0.0", description: "Team tools" })) },
    { path: "skills/review/SKILL.md", data: Buffer.from("---\nname: review\ndescription: Review changes\n---\nReview changes.\n") },
  ]);

  beforeEach(async () => {
    root = fixtureRoot = await mkdtemp(join(tmpdir(), "ave-mutation-admission-"));
    vi.clearAllMocks();
    store = await ContentStore.open({ root: join(root, "packages"), activation });
  });
  afterEach(async () => {
    setAppRelaunchRequested(false);
    if (root !== fixtureRoot) {
      _resetAveHomeTrustForTest();
      aveHome._resetAveHomePrivacyForTest();
      vi.unstubAllEnvs();
    }
    // A boot-only case can still be releasing its settings directory hold.
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 8 });
  });

  it("reopens a minimal local agent plugin under its portable name", async () => {
    const data = Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "7.review", extra: true }));
    const staged = stageLocalAgentPlugin([{ path: "plugin.json", data }]);
    expect(staged.plan.version).toBe(`0.0.0+t${staged.contentSha256}`);
    await store.install(staged);
    const reopened = await ContentStore.open({ root: join(root, "packages"), activation });
    const result = await reopened.load();
    expect(result.broken).toEqual([]);
    expect(result.loaded).toMatchObject([{ entry: { kind: "agent-plugin", name: "7.review" } }]);
    const [installed] = result.loaded;
    if (!installed) throw new Error("Expected the installed agent plugin");
    expect(readFileSync(join(installed.dir, "plugin.json"))).toEqual(data);
  });

  async function bootFixture(): Promise<void> {
    setFixtureOwner(root);
    root = join(root, "home");
    vi.stubEnv("AVE_HOME", root);
    const privacy = aveHome.ensureAveHomePrivate(root);
    expect(privacy.enforcement, JSON.stringify(privacy)).toBe("win32-dacl");
    aveHome.setAveHomePrivacyAtBoot(privacy);
    migrateAveHomeConfiguration(root);
    evaluateAveHomeTrustAtBoot(root);
    store = await ContentStore.open({ root: join(root, "packages"), activation });
  }

  function restamp(): void {
    execFileSync(aveHome.win32SystemBinary("icacls"), [root, "/grant", "*S-1-1-0:W", "/q"], {
      windowsHide: true, stdio: "pipe",
    });
  }

  it.runIf(process.platform === "win32").each(["after load", "after runtime preparation", "by revocation during preparation"] as const)("retains each installed content view when reload admission is refused %s", async (phase) => {
    if (phase !== "by revocation during preparation") await bootFixture();
    const settingsService = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption });
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settingsService);
    const credentials = vi.spyOn(mcpManager, "registerBundledCredentialSource");
    const publishMcp = vi.spyOn(mcpManager, "publishBundledGeneration");
    const setInstalledAgentPlugins = vi.fn();
    const skillStore = {
      setInstalledPackages: vi.fn(), setInstalledAgentPlugins,
      prepareInstalledAgentPlugins: (items: unknown) => () => setInstalledAgentPlugins(items),
    };
    const deps = { settingsService, mcpManager, skillStore, getMainWindow: () => null } as unknown as IpcDeps;
    const snapshots = (version: string, label: string): { loaded: storeModule.LoadedContent[]; broken: [] } => {
      const dir = join(root, "packages", version);
      const origin = { sourceId: "fixture", sourceOrigin: "custom" as const, commit: "a".repeat(40),
        packagePath: "content/fixture", version, contentSha256: "a".repeat(64), installedAt: "2026-09-24T00:00:00.000Z" };
      const routines = Buffer.from(JSON.stringify({ version: 1, templates: [{ id: "daily", title: label, description: "Draft",
        trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", prePrompt: "Write" }] }));
      return { broken: [], loaded: [{
        entry: { kind: "font", name: "fixture-font", version, origin }, dir,
        content: { kind: "font", family: "Fixture Sans", faces: [{ file: "files/fixture.woff2", format: "woff2", weight: "400", style: "normal" }] },
      }, {
        entry: { kind: "agent-plugin", name: "team-kit", version, origin }, dir,
        content: { kind: "agent-plugin", files: [{ path: "ai.agent-connector.ave/routines.json", data: routines }],
          components: { skills: [], agents: [], prompts: [], hooks: [],
            routineTemplates: [{ id: "daily", title: label, trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", digest: "a".repeat(64) }],
            mcpServers: { notes: { transport: "http", url: "https://notes.example.test/mcp", auth: "api-key", apiKeyHeader: `X-${label}`, digest: "a".repeat(64) } },
          } },
      }] };
    };
    const load = vi.spyOn(ContentStore.prototype, "load").mockResolvedValueOnce(snapshots("1.0.0", "Old"));
    const runtime = await loadInstalledContent(deps, "fixture-token", join(root, "packages"));
    const priorAsset = runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2");
    const priorView = runtime.service.installed();
    const source = credentials.mock.calls[0]?.[1];
    expect(priorView.routineTemplates).toMatchObject([{ title: "Old" }]);
    expect(priorAsset?.path).toContain("1.0.0");
    expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
    setInstalledAgentPlugins.mockClear();
    publishMcp.mockClear();
    const prepare = mcpManager.prepareBundledGeneration.bind(mcpManager);
    const stagedMcp = vi.spyOn(mcpManager, "prepareBundledGeneration");
    try {
      load.mockImplementationOnce(async () => {
        if (phase === "after load") restamp();
        return snapshots("2.0.0", "New");
      });
      if (phase !== "after load") {
        stagedMcp.mockImplementationOnce(async (...args) => {
          const prepared = await prepare(...args);
          if (phase === "by revocation during preparation") {
            revocationRegistry.replace([{ kind: "agent-plugin", name: "team-kit", sourceId: "fixture",
              versions: "2.0.0", action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z" }]);
          } else {
            restamp();
          }
          return prepared;
        });
      }
      await expect(runtime.reload()).rejects.toMatchObject(phase === "by revocation during preparation"
        ? { code: "PACKAGE_REVOKED" } : { reason: "permissions" });
      expect(runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2")).toEqual(priorAsset);
      expect(runtime.service.installed()).toEqual(priorView);
      expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
      expect(setInstalledAgentPlugins).not.toHaveBeenCalled();
      expect(publishMcp).not.toHaveBeenCalled();
      if (phase !== "after load") expect(stagedMcp).toHaveBeenCalledOnce();
    } finally {
      if (phase === "by revocation during preparation") revocationRegistry.resetForTesting();
      stagedMcp.mockRestore();
      publishMcp.mockRestore();
      load.mockRestore();
      credentials.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("checks authority once per attempted content commit turn", async () => {
    await bootFixture();
    const target = join(root, "packages", "ledger.json");
    const admission = vi.spyOn(aveHome, "assertAveHomeAuthorityEffect");
    const realRename = (await vi.importActual<typeof import("node:fs")>("node:fs")).renameSync;
    const turnCounts: number[] = [];
    const nestedChecks: number[] = [];
    const rename = vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === target) {
        turnCounts.push(admission.mock.calls.length);
        if (turnCounts.length === 1) throw Object.assign(new Error("fixture lock"), { code: "EBUSY" });
      }
      return realRename(from, to);
    });
    const publish = vi.fn();
    try {
      await writeAuthorityFileAtomicAtPath(target, JSON.stringify({ version: 1, packages: [] }), {
        validate: () => {
          const before = admission.mock.calls.length;
          publishAveHomeAuthority(bindAveHomeAuthority(target), () => undefined);
          nestedChecks.push(admission.mock.calls.length - before);
        },
        publish,
      });
      expect(turnCounts).toHaveLength(2);
      const [first, second] = turnCounts;
      if (first === undefined || second === undefined) throw new Error("Expected two rename attempts");
      expect(second - first).toBe(1);
      expect(nestedChecks).toEqual([0, 0]);
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      rename.mockRestore();
      admission.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("refuses ledger staging after the writer finishes directory preparation", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const open = vi.spyOn(fs, "open");
    const prepare = vi.spyOn(fs, "chmod").mockImplementation(async (path, mode) => {
      chmodSync(path, mode);
      if (path === packages) restamp();
    });
    try {
      await expect(store.install(staged())).rejects.toMatchObject({ reason: "permissions" });
      expect(prepare.mock.calls.some(([path]) => path === packages)).toBe(true);
      expect(open.mock.calls.some(([path]) => String(path).includes("ledger.json."))).toBe(false);
      expect(existsSync(join(packages, "ledger.json"))).toBe(false);
      expect(store.list()).toEqual([]);
    } finally {
      prepare.mockRestore();
      open.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("retains every installed content view when reload admission is refused", async () => {
    await bootFixture();
    const settingsService = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption });
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settingsService);
    const credentials = vi.spyOn(mcpManager, "registerBundledCredentialSource");
    const setInstalledAgentPlugins = vi.fn();
    const skillStore = {
      setInstalledPackages: vi.fn(), setInstalledAgentPlugins,
      prepareInstalledAgentPlugins: (items: unknown) => () => setInstalledAgentPlugins(items),
    };
    const deps = { settingsService, mcpManager, skillStore, getMainWindow: () => null } as unknown as IpcDeps;
    const snapshots = (version: string, label: string): { loaded: storeModule.LoadedContent[]; broken: [] } => {
      const dir = join(root, "packages", version);
      const origin = { sourceId: "fixture", sourceOrigin: "custom" as const, commit: "a".repeat(40),
        packagePath: "content/fixture", version, contentSha256: "a".repeat(64), installedAt: "2026-09-24T00:00:00.000Z" };
      const routines = Buffer.from(JSON.stringify({ version: 1, templates: [{ id: "daily", title: label, description: "Draft",
        trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", prePrompt: "Write" }] }));
      return { broken: [], loaded: [{
        entry: { kind: "font", name: "fixture-font", version, origin }, dir,
        content: { kind: "font", family: "Fixture Sans", faces: [{ file: "files/fixture.woff2", format: "woff2", weight: "400", style: "normal" }] },
      }, {
        entry: { kind: "agent-plugin", name: "team-kit", version, origin }, dir,
        content: { kind: "agent-plugin", files: [{ path: "ai.agent-connector.ave/routines.json", data: routines }],
          components: { skills: [], agents: [], prompts: [], hooks: [],
            routineTemplates: [{ id: "daily", title: label, trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", digest: "a".repeat(64) }],
            mcpServers: { notes: { transport: "http", url: "https://notes.example.test/mcp", auth: "api-key", apiKeyHeader: `X-${label}`, digest: "a".repeat(64) } },
          } },
      }] };
    };
    const load = vi.spyOn(ContentStore.prototype, "load").mockResolvedValueOnce(snapshots("1.0.0", "Old"));
    const runtime = await loadInstalledContent(deps, "fixture-token", join(root, "packages"));
    const priorAsset = runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2");
    const priorView = runtime.service.installed();
    const source = credentials.mock.calls[0]?.[1];
    expect(priorView.routineTemplates).toMatchObject([{ title: "Old" }]);
    expect(priorAsset?.path).toContain("1.0.0");
    expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
    setInstalledAgentPlugins.mockClear();
    const prepare = InstalledContentService.prototype.prepare;
    const afterPreparation = vi.spyOn(InstalledContentService.prototype, "prepare").mockImplementationOnce(function (this: InstalledContentService, ...args) {
      const prepared = prepare.apply(this, args);
      restamp();
      return prepared;
    });
    try {
      load.mockResolvedValueOnce(snapshots("2.0.0", "New"));
      await expect(runtime.reload()).rejects.toMatchObject({ reason: "permissions" });
      expect(runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2")).toEqual(priorAsset);
      expect(runtime.service.installed()).toEqual(priorView);
      expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
      expect(setInstalledAgentPlugins).not.toHaveBeenCalled();
    } finally {
      afterPreparation.mockRestore();
      load.mockRestore();
      credentials.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each([false, true])("keeps a named payload recoverable through persistent drift (predecessor: %s)", async (replacement) => {
    await bootFixture();
    const candidate = staged();
    const prior = replacement ? (await store.install(candidate)).entry : undefined;
    let failedEntry: ledgerModule.LedgerEntry | undefined;
    activation.activate.mockImplementationOnce(async (_content, entry) => {
      failedEntry = entry;
      restamp();
      aveHome.assertAveHomeAcceptsInstalls();
      return { retired: Promise.resolve() };
    });
    await expect(store.install(candidate, { adopt: true })).rejects.toMatchObject({ reason: "permissions" });
    expect(failedEntry).toBeDefined();
    if (!failedEntry) throw new Error("Expected a staged install");
    const stagedPath = join(store.packageDir(failedEntry), "plugin.json");
    const stagedBytes = readFileSync(stagedPath);
    if (prior) expect(existsSync(store.packageDir(prior))).toBe(true);
    const path = join(root, "packages", "ledger.json");
    expect((await ContentLedger.open(path)).get(candidate.plan.kind, candidate.plan.name)).toEqual(prior);
    expect(store.list()).toEqual(prior ? [prior] : []);
    expect((await store.load()).loaded.map(({ entry }) => entry)).toEqual(prior ? [prior] : []);
    expect((await ContentStore.open({ root: join(root, "packages"), activation })).list()).toEqual(prior ? [prior] : []);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(root));
    const reopened = await ContentStore.open({ root: join(root, "packages"), activation });
    expect(reopened.list()).toEqual(prior ? [prior] : []);
    expect((await ContentLedger.open(path)).get(candidate.plan.kind, candidate.plan.name)).toEqual(prior);
    expect(await reopened.sweep()).toEqual([]);
    expect(readFileSync(stagedPath)).toEqual(stagedBytes);
    if (prior) expect(existsSync(store.packageDir(prior))).toBe(true);
  });

  it.runIf(process.platform === "win32")("reads the predecessor while an older pending ledger awaits recovery", async () => {
    await bootFixture();
    const installed = (await store.install(staged())).entry;
    if (!installed.origin.installId) throw new Error("Expected a new install identity");
    const prior: ledgerModule.LedgerEntry = {
      ...installed, kind: "skill",
      origin: { ...installed.origin, sourceId: "fixture", sourceOrigin: "custom", commit: "a".repeat(40), consent: undefined,
        payloadDir: ledgerModule.installPayloadDir("skill", installed.name, installed.origin.installId) },
    };
    const installId = "10000000-1000-4000-8000-100000000000";
    const candidate = { ...prior, origin: { ...prior.origin, installId, payloadDir: ledgerModule.installPayloadDir(prior.kind, prior.name, installId) } };
    const candidateDir = store.packageDir(candidate);
    await fs.cp(store.packageDir(installed), candidateDir, { recursive: true });
    const path = join(root, "packages", "ledger.json");
    await writeFileAtomicAtPath(path, JSON.stringify({ version: 1, packages: [candidate], pendingInstall: { installId, previous: prior } }));
    restamp();
    const open = () => ContentStore.open({ root: join(root, "packages"), activation });
    expect((await open()).list()).toEqual([prior]);
    expect(existsSync(candidateDir)).toBe(true);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(root));
    expect((await open()).list()).toEqual([prior]);
    expect(readFileSync(path, "utf8")).not.toContain("pendingInstall");
    expect(existsSync(candidateDir)).toBe(false);
  });

  it.runIf(process.platform === "win32").each(["permissions", "recovery"] as const)("preserves the selected messaging revision through %s refusal", async (reason) => {
    await bootFixture();
    const makeSettings = () => new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    const makeStore = (settingsService: SettingsService) => ContentStore.open({
      root: join(root, "packages"),
      activation: createContentActivation({ settingsService } as IpcDeps),
      settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    });
    const stage = stagedMessaging;
    const settings = makeSettings();
    const selected = await makeStore(settings);
    const first = (await selected.install(stage("1.0.0", "a"))).entry;
    if (reason === "permissions") {
      const original = settings.patch.bind(settings);
      const patch = vi.spyOn(settings, "patch").mockImplementationOnce((...args) => { restamp(); return original(...args); });
      try {
        await expect(selected.install(stage("2.0.0", "b"))).rejects.toMatchObject({ reason });
      } finally { patch.mockRestore(); }
    } else {
      const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" as const };
      const ledgerPath = join(root, "packages", "ledger.json");
      const savedLedger = readFileSync(ledgerPath, "utf8");
      await writeFileAtomicAtPath(ledgerPath, "unreadable ledger");
      const recovering = new SettingsService(options);
      expect(recovering.get("marketplace").installedMessagingConnections).toEqual([]);
      await writeFileAtomicAtPath(ledgerPath, savedLedger);
      const reopenedInSession = await makeStore(recovering);
      const write = vi.spyOn(fsPromises, "writeFile").mockClear();
      const mkdir = vi.spyOn(fsPromises, "mkdir").mockClear();
      await expect(reopenedInSession.install(stage("2.0.0", "b"))).rejects.toThrow("recovery");
      await expect(reopenedInSession.install(stage("1.0.0", "c", "first-install"))).rejects.toThrow("recovery");
      await expect(reopenedInSession.uninstall("messaging-connection", "fixture-chat", EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
      expect(write).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
      expect(readFileSync(ledgerPath, "utf8")).toBe(savedLedger);
    }
    const reopenedSettings = makeSettings();
    const reopened = await makeStore(reopenedSettings);
    expect(reopened.list()).toEqual([first]);
    expect(reopenedSettings.get("marketplace").installedMessagingConnections.map(({ label }) => label)).toEqual(["Fixture 1.0.0"]);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(root));
    await reopened.sweep();
    expect(existsSync(reopened.packageDir(first))).toBe(true);
    await reopened.uninstall("messaging-connection", "fixture-chat", EMPTY_MARKETPLACE_POLICY);
    expect((await makeStore(makeSettings())).list()).toEqual([]);
    expect(makeSettings().get("marketplace").installedMessagingConnections).toEqual([]);
  });

  it.runIf(process.platform === "win32").each([
    "ledger-backed provider", "ledger-backed messaging", "sealed settings-only provider", "refused adoption",
  ] as const)("keeps a legacy selection after staging a candidate for a %s", async (scenario) => {
    await bootFixture();
    const packageRoot = join(root, "packages");
    const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
    const sealedPreset = { ...PROVIDER_PRESET, providerId: "sealed-router", label: "Sealed router" };
    const messaging = stagedMessaging();
    if (messaging.content.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
    const initial = new SettingsService(options);
    await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await initial.installMarketplaceProviderPreset(sealedPreset);
    await initial.patch({ marketplace: { installedMessagingConnections: [messaging.content.connection] } });
    for (const { providerId } of [PROVIDER_PRESET, sealedPreset]) {
      await initial.setSecret(marketplaceProviderPresetSecretKey(providerId), providerId);
    }
    const legacy = [
      (await store.install(stagedProvider())).entry,
      (await store.install(messaging)).entry,
    ];
    const bootSettings = () => new SettingsService({ ...options, sealLegacyMarketplace: true });
    const settings = bootSettings();
    const open = (settingsService: SettingsService) => ContentStore.open({
      root: packageRoot,
      activation: createContentActivation({ settingsService } as IpcDeps),
      settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    });
    const active = await open(settings);
    const settingsPath = settingsFilePath(root);
    const original = readFileSync(settingsPath);
    const refused = new Error("Fixture refused before settings write");
    if (scenario === "ledger-backed provider") {
      vi.spyOn(settings, "installMarketplaceProviderPreset").mockRejectedValueOnce(refused);
      await expect(active.install(stagedProvider({ ...PROVIDER_PRESET, label: "Replacement" }, "2.0.0", "b"))).rejects.toBe(refused);
    } else if (scenario === "ledger-backed messaging") {
      vi.spyOn(settings, "patch").mockRejectedValueOnce(refused);
      await expect(active.install(stagedMessaging("2.0.0", "b"))).rejects.toBe(refused);
    } else if (scenario === "refused adoption") {
      vi.spyOn(settings, "patch").mockRejectedValueOnce(refused);
      await expect(active.install(stagedProvider(sealedPreset), { adopt: true })).rejects.toBe(refused);
    } else {
      await expect(active.install(stagedProvider({ ...sealedPreset, label: "Replacement" }))).rejects.toThrow("settings already hold this id");
    }
    expect(readFileSync(settingsPath)).toEqual(original);
    const ledgerPath = join(packageRoot, "ledger.json");
    const stagedLedger = readFileSync(ledgerPath);
    const revisions = JSON.parse(stagedLedger.toString("utf8")).settingsRevisions as storeModule.LoadedContent["entry"][];
    expect(revisions.map((entry) => existsSync(active.packageDir(entry)))).toEqual([false]);

    for (let restart = 0; restart < 2; restart++) {
      const restarted = bootSettings();
      expect(restarted.getSavedMarketplaceContentSelection()).toEqual({ status: "verified", selections: {} });
      expect(restarted.get("marketplace").installedProviderPresets).toMatchObject([PROVIDER_PRESET, sealedPreset]);
      expect(restarted.get("marketplace").installedMessagingConnections).toEqual([messaging.content.connection]);
      for (const { providerId } of [PROVIDER_PRESET, sealedPreset]) {
        expect(await restarted.getSecret(marketplaceProviderPresetSecretKey(providerId))).toBe(providerId);
      }
      const reopened = await open(restarted);
      expect(await reopened.sweep()).toEqual([]);
      expect((await reopened.load()).loaded.map(({ entry }) => entry)).toEqual(legacy);
      expect(readFileSync(ledgerPath)).toEqual(stagedLedger);
    }

    const altered = JSON.parse(original.toString("utf8")) as AppSettings;
    altered.marketplace.installedProviderPresets[scenario.startsWith("ledger-backed") ? 0 : 1].baseUrl = "https://other.example.test/v1";
    await fs.writeFile(settingsPath, JSON.stringify(altered));
    const withheld = bootSettings();
    const unaffected = scenario.startsWith("ledger-backed") ? sealedPreset : PROVIDER_PRESET;
    expect(withheld.get("marketplace").installedProviderPresets).toEqual([unaffected]);
    expect(await withheld.getSecret(marketplaceProviderPresetSecretKey(unaffected.providerId))).toBe(unaffected.providerId);
  });

  it.runIf(process.platform === "win32").each(["replacement", "adoption", "removal"] as const)(
    "withholds restored legacy settings after a committed %s",
    async (operation) => {
      await bootFixture();
      const packageRoot = join(root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const settingsPath = settingsFilePath(root);
      const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
      const bootSettings = () => new SettingsService({ ...options, sealLegacyMarketplace: true });
      const initial = new SettingsService(options);
      const messaging = stagedMessaging();
      if (messaging.content.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
      const { connection } = messaging.content;
      const legacy = operation === "adoption" ? undefined : (await store.install(messaging)).entry;
      if (legacy) await initial.patch({ marketplace: { installedMessagingConnections: [connection] } });
      else await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
      const settings = bootSettings();
      expect(settings.getSavedMarketplaceContentSelection()).toEqual({ status: "verified", selections: {} });
      const original = readFileSync(settingsPath);
      const activation = createContentActivation({ settingsService: settings, getMainWindow: () => null } as IpcDeps);
      const retirement = deferred<void>();
      const active = await ContentStore.open({
        root: packageRoot,
        settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
        activation: {
          ...activation,
          async activate(...args) {
            const result = await activation.activate(...args);
            return args[2] ? { retired: retirement.promise } : result;
          },
          async deactivate(...args) {
            await activation.deactivate(...args);
            return { retired: retirement.promise };
          },
        },
      });
      if (operation === "replacement") {
        const refused = new Error("Fixture refused the settings rename");
        const realRename = (await vi.importActual<typeof import("node:fs")>("node:fs")).renameSync;
        const rename = vi.mocked(renameSync).mockImplementation((from, to) => {
          if (to !== settingsPath) return realRename(from, to);
          // The candidate and its receipt are durable, but the settings rename has yet to run.
          expect(bootSettings().get("marketplace").installedMessagingConnections).toEqual([connection]);
          throw refused;
        });
        try {
          await expect(active.install(stagedMessaging("2.0.0", "b"))).rejects.toBe(refused);
        } finally {
          rename.mockRestore();
        }
        expect(readFileSync(settingsPath)).toEqual(original);
        expect(bootSettings().get("marketplace").installedMessagingConnections).toEqual([connection]);
      }
      let selected: string;
      if (operation === "removal") {
        await active.uninstall(messaging.plan.kind, messaging.plan.name, EMPTY_MARKETPLACE_POLICY);
        const selection = settings.getSavedMarketplaceContentSelection();
        if (selection.status !== "verified") throw new Error("Expected a committed removal");
        selected = selection.selections[`messaging-connection:${messaging.plan.name}`] ?? "";
        expect(active.list()).toEqual([]);
      } else {
        const staged = operation === "adoption" ? stagedProvider() : stagedMessaging("2.0.0", "b");
        const { entry } = await active.install(staged, { adopt: operation === "adoption" });
        selected = entry.origin.installId ?? "";
        expect(active.list()).toEqual([entry]);
      }
      expect(selected).toBeTruthy();
      expect(readFileSync(settingsPath)).not.toEqual(original);
      const committedLedger = readFileSync(ledgerPath);
      const evidencePath = legacy ? join(active.packageDir(legacy), "connection.json") : ledgerPath;
      const evidence = readFileSync(evidencePath);
      if (!legacy) {
        expect(JSON.parse(evidence.toString("utf8")).legacySettings).toHaveProperty([`provider:${PROVIDER_PRESET.providerId}`]);
      }
      await fs.writeFile(settingsPath, original);

      for (let restart = 0; restart < 2; restart++) {
        const restarted = bootSettings();
        const { store: reopened } = await loadInstalledContent({
          settingsService: restarted,
          mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
          getMainWindow: () => null,
        } as unknown as IpcDeps, "token", packageRoot);
        const selection = restarted.getSavedMarketplaceContentSelection();
        expect(selection.status === "verified" && [...selection.repair?.keys() ?? []]).toEqual([
          legacy ? `messaging-connection:${legacy.name}` : `provider:${PROVIDER_PRESET.providerId}`,
        ]);
        expect(restarted.get("marketplace").installedMessagingConnections).toEqual([]);
        expect(restarted.get("marketplace").installedProviderPresets).toEqual([]);
        expect((await reopened.load()).loaded).toEqual([]);
        expect(readFileSync(evidencePath)).toEqual(evidence);
        expect(readFileSync(ledgerPath)).toEqual(committedLedger);
      }
    },
  );

  it.runIf(process.platform === "win32").each([
    "missing", "unreadable", "unmatched", "malformed", "malformed credential", "missing declaration",
  ] as const)(
    "retains a provider payload and credential through two boots with %s settings",
    async (failure) => {
      await bootFixture();
      const makeSettings = () => new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const packageRoot = join(root, "packages");
      const makeRuntime = (settingsService: SettingsService) => loadInstalledContent({
        settingsService,
        mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
        getMainWindow: () => null,
      } as unknown as IpcDeps, "token", packageRoot);
      const settings = makeSettings();
      const runtime = await makeRuntime(settings);
      const { entry } = await runtime.store.install(stagedProvider());
      const credential = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
      await settings.setSecret(credential, "fixture-selected-key");
      const settingsPath = settingsFilePath(root);
      const savedSettings = readFileSync(settingsPath, "utf8");
      const ledgerPath = join(packageRoot, "ledger.json");
      const savedLedger = readFileSync(ledgerPath, "utf8");
      if (failure === "missing") await fs.unlink(settingsPath);
      else if (failure === "unreadable") await fs.writeFile(settingsPath, "unreadable settings");
      else if (failure === "malformed") {
        const invalid = JSON.parse(savedSettings) as { marketplace: { contentSelections: unknown } };
        invalid.marketplace.contentSelections = { [`provider:${PROVIDER_PRESET.providerId}`]: true };
        await fs.writeFile(settingsPath, JSON.stringify(invalid));
      } else if (failure === "unmatched") {
        const unmatched = JSON.parse(savedSettings) as AppSettings;
        unmatched.marketplace.contentSelections = { [`provider:${PROVIDER_PRESET.providerId}`]: "00000000-0000-4000-8000-000000000099" };
        await fs.writeFile(settingsPath, JSON.stringify(unmatched));
      } else {
        const invalid = JSON.parse(savedSettings) as AppSettings;
        // The surviving base-slot key must not be read when a selected revision is malformed.
        if (failure === "malformed credential") invalid.marketplace.contentProviderKeyRevisions = {
          [PROVIDER_PRESET.providerId]: "invalid-revision",
        };
        else invalid.marketplace.installedProviderPresets = [];
        await fs.writeFile(settingsPath, JSON.stringify(invalid));
      }
      const damagedSettings = failure === "missing" ? undefined : readFileSync(settingsPath, "utf8");

      for (let boot = 0; boot < 2; boot++) {
        const settingsAtBoot = makeSettings();
        expect(settingsAtBoot.get("marketplace").installedProviderPresets).toEqual([]);
        expect(await settingsAtBoot.getSecret(credential)).toBeNull();
        const withheld = await makeRuntime(settingsAtBoot);
        expect(withheld.store.list()).toEqual([]);
        if (damagedSettings !== undefined) expect(readFileSync(settingsPath, "utf8")).toBe(damagedSettings);
        else expect(existsSync(settingsPath)).toBe(false);
        expect(readFileSync(ledgerPath, "utf8")).toBe(savedLedger);
        expect(existsSync(runtime.store.packageDir(entry))).toBe(true);
      }
      await fs.writeFile(settingsPath, savedSettings);
      const restored = makeSettings();
      expect((await makeRuntime(restored)).store.list()).toEqual([entry]);
      expect(restored.get("marketplace").installedProviderPresets).toMatchObject([PROVIDER_PRESET]);
      expect(await restored.getSecret(credential)).toBe("fixture-selected-key");
    },
  );

  it.runIf(process.platform === "win32")("keeps damaged settings evidence and withholds selected content after ordinary saves", async () => {
    await bootFixture();
    const makeSettings = () => new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    const packageRoot = join(root, "packages");
    const makeRuntime = (settingsService: SettingsService) => loadInstalledContent({
      settingsService,
      mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
      getMainWindow: () => null,
    } as unknown as IpcDeps, "token", packageRoot);

    const settings = makeSettings();
    const installed = await makeRuntime(settings);
    const { entry } = await installed.store.install(stagedProvider());
    const credential = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    await settings.setSecret(credential, "fixture-selected-key");
    const settingsPath = settingsFilePath(root);
    const original = readFileSync(settingsPath);
    const ledgerPath = join(packageRoot, "ledger.json");
    const ledger = readFileSync(ledgerPath);
    const corrupt = Buffer.from([0xff, 0x00, 0xfe]);
    await fs.writeFile(settingsPath, corrupt);

    const recovering = makeSettings();
    const runtime = await makeRuntime(recovering);
    expect(runtime.store.list()).toEqual([]);
    expect(readFileSync(settingsPath)).toEqual(corrupt);
    const choice = { features: { onboardingCompleted: true }, marketplace: { autoUpdate: false } };
    const backup = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockRejectedValueOnce(new Error("fixture backup failed"));
    try {
      await expect(recovering.patch(choice)).rejects.toThrow("fixture backup failed");
    } finally {
      backup.mockRestore();
    }
    expect(readFileSync(settingsPath)).toEqual(corrupt);
    expect(recovering.get("features")?.onboardingCompleted).toBeUndefined();
    await recovering.patch(choice);

    const reopened = makeSettings();
    expect(reopened.get("features")?.onboardingCompleted).toBe(true);
    expect(reopened.get("marketplace").autoUpdate).toBe(false);
    expect(reopened.get("marketplace").installedProviderPresets).toEqual([]);
    expect(reopened.getSavedMarketplaceContentSelection()).toEqual({ status: "unavailable" });
    expect(await reopened.hasStoredSecret(credential)).toBe(false);
    expect(await reopened.getSecret(credential)).toBeNull();
    const withheld = await makeRuntime(reopened);
    expect(withheld.store.list()).toEqual([]);
    await expect(withheld.store.install(stagedProvider())).rejects.toThrow("recovery");
    await expect(reopened.installMarketplaceProviderPreset(PROVIDER_PRESET)).rejects.toThrow("recovery");
    expect(readFileSync(ledgerPath)).toEqual(ledger);
    expect(existsSync(installed.store.packageDir(entry))).toBe(true);
    const backups = (await readdir(root)).filter((name) => name.startsWith("ave-settings.json.corrupt-") && name.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, backups[0]!))).toEqual(corrupt);

    await fs.writeFile(settingsPath, original);
    await expect(reopened.patch({ features: { onboardingCompleted: false } })).rejects.toThrow("Settings changed during recovery");
    expect(readFileSync(settingsPath)).toEqual(original);
    const restored = makeSettings();
    expect((await makeRuntime(restored)).store.list()).toEqual([entry]);
    expect(await restored.getSecret(credential)).toBe("fixture-selected-key");
  });

  it.runIf(process.platform === "win32").each(["missing", "digest mismatch"] as const)(
    "keeps predecessor evidence across two boot sweeps when the selected payload has %s",
    async (damage) => {
      await bootFixture();
      const makeSettings = () => new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const packageRoot = join(root, "packages");
      const settings = makeSettings();
      const contentActivation = createContentActivation({ settingsService: settings } as IpcDeps);
      const active = await ContentStore.open({
        root: packageRoot,
        settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
        activation: {
          ...contentActivation,
          async activate(...args) {
            const result = await contentActivation.activate(...args);
            // Simulate interruption before the replaced generation's files could be collected.
            return args[2] ? { retired: new Promise<void>(() => {}) } : result;
          },
        },
      });
      const { entry: predecessor } = await active.install(stagedProvider());
      const { entry: selected } = await active.install(stagedProvider({ ...PROVIDER_PRESET, label: "Replacement" }, "2.0.0", "b"));
      const predecessorFile = join(active.packageDir(predecessor), "provider.json");
      const predecessorBytes = readFileSync(predecessorFile);
      const ledgerPath = join(packageRoot, "ledger.json");
      const ledgerBytes = readFileSync(ledgerPath, "utf8");
      const selectedPath = active.packageDir(selected);
      const selectedFile = join(selectedPath, "provider.json");
      const selectedBytes = readFileSync(selectedFile);
      if (damage === "missing") await fs.rm(selectedPath, { recursive: true });
      else await fs.writeFile(selectedFile, JSON.stringify({ ...PROVIDER_PRESET, label: "Changed after selection" }));

      const boot = () => loadInstalledContent({
        settingsService: makeSettings(),
        mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
        getMainWindow: () => null,
      } as unknown as IpcDeps, "token", packageRoot);
      for (let i = 0; i < 2; i++) {
        const { store: reopened } = await boot();
        expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBytes);
        expect(readFileSync(predecessorFile)).toEqual(predecessorBytes);
        expect(await reopened.load()).toEqual({ loaded: [], broken: [] });
      }
      await fs.mkdir(selectedPath, { recursive: true });
      await fs.writeFile(selectedFile, selectedBytes);
      await boot();
      expect(existsSync(predecessorFile)).toBe(false);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8")).settingsRevisions).toEqual([selected]);
    },
  );

  it.runIf(process.platform === "win32")("loads selected content while retaining a damaged retired payload", async () => {
    await bootFixture();
    const packageRoot = join(root, "packages");
    const makeSettings = () => new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption });
    const settings = makeSettings();
    const contentActivation = createContentActivation({ settingsService: settings } as IpcDeps);
    const active = await ContentStore.open({
      root: packageRoot,
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
      activation: {
        ...contentActivation,
        async activate(...args) {
          const result = await contentActivation.activate(...args);
          // Leave replaced generations on disk for the next boot to collect.
          return args[2] ? { retired: new Promise<void>(() => {}) } : result;
        },
      },
    });
    const { entry: retired } = await active.install(stagedProvider());
    const { entry: provider } = await active.install(stagedProvider({ ...PROVIDER_PRESET, label: "Replacement" }, "2.0.0", "b"));
    const { entry: retiredMessaging } = await active.install(stagedMessaging());
    const { entry: messaging } = await active.install(stagedMessaging("2.0.0", "b"));
    const retiredFile = join(active.packageDir(retired), "provider.json");
    const original = readFileSync(retiredFile);
    const damaged = Buffer.from("damaged retired provider");
    await fs.writeFile(retiredFile, damaged);

    const boot = () => loadInstalledContent({
      settingsService: makeSettings(),
      mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
      getMainWindow: () => null,
    } as unknown as IpcDeps, "token", packageRoot);
    const revisions = () => JSON.parse(readFileSync(join(packageRoot, "ledger.json"), "utf8")).settingsRevisions;
    for (let i = 0; i < 2; i++) {
      const { store: reopened } = await boot();
      const { loaded, broken } = await reopened.load();
      expect(loaded.map(({ entry }) => entry)).toEqual([provider, messaging]);
      expect(broken).toEqual([]);
      expect(readFileSync(retiredFile)).toEqual(damaged);
      expect(existsSync(active.packageDir(retiredMessaging))).toBe(false);
      expect(revisions()).toEqual([retired, provider, messaging]);
    }

    await fs.writeFile(retiredFile, original);
    await boot();
    expect(existsSync(active.packageDir(retired))).toBe(false);
    expect(revisions()).toEqual([provider, messaging]);
  });

  it.runIf(process.platform === "win32").each(["pending review", "unmatched selector", "authority lost during install preparation"] as const)(
    "refuses %s before writing any marketplace payload or ledger bytes",
    async (failure) => {
      await bootFixture();
      const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const packageRoot = join(root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const activation = createContentActivation({ settingsService: settings } as IpcDeps);
      const first = await ContentStore.open({
        root: packageRoot, activation, settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
      });
      const { entry } = await first.install(stagedProvider());
      const ledgerBytes = readFileSync(ledgerPath, "utf8");
      const settingsBytes = readFileSync(settingsFilePath(root), "utf8");
      const getSelection = (): ledgerModule.MarketplaceContentSelection => failure === "unmatched selector"
        ? { status: "verified", selections: { [`provider:${entry.name}`]: "10000000-1000-4000-8000-100000000099" } }
        : settings.getSavedMarketplaceContentSelection();
      const read = homeTrust.readAveHomeInput;
      const readSync = homeTrust.readAveHomeInputSync;
      let ledgerPending = failure === "pending review";
      const untrust = (path: string, input: homeTrust.AveHomeInput): homeTrust.AveHomeInput =>
        ledgerPending && path === ledgerPath && input.status === "trusted"
          ? { ...input, status: "untrusted", reason: "changed" } : input;
      const pending = vi.spyOn(homeTrust, "readAveHomeInput").mockImplementation(async (path) => untrust(path, await read(path)));
      const pendingSync = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementation((path, options) => untrust(path, readSync(path, options)));
      try {
        const reopened = await ContentStore.open({ root: packageRoot, activation, settingsSelections: getSelection });
        const payloadWrite = vi.mocked(fsPromises.writeFile).mockClear();
        const payloadMkdir = vi.mocked(fsPromises.mkdir).mockClear();
        const ledgerWrite = vi.spyOn(ledgerModule.ContentLedger.prototype, "stageSettingsRevision").mockClear();
        try {
          const outcome = await Promise.allSettled([
            reopened.install(stagedProvider({ ...PROVIDER_PRESET, label: "Replacement" }, "2.0.0", "b"), {
              assertConsent: () => { if (failure === "authority lost during install preparation") ledgerPending = true; },
            }),
            reopened.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY),
          ]);
          if (failure === "authority lost during install preparation") expect(ledgerPending).toBe(true);
          expect(payloadMkdir).not.toHaveBeenCalled();
          expect(payloadWrite).not.toHaveBeenCalled();
          expect(ledgerWrite).not.toHaveBeenCalled();
          expect(outcome.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
          expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBytes);
          expect(readFileSync(settingsFilePath(root), "utf8")).toBe(settingsBytes);
          expect(existsSync(first.packageDir(entry))).toBe(true);
        } finally {
          ledgerWrite.mockRestore();
        }
      } finally {
        pending.mockRestore();
        pendingSync.mockRestore();
      }
    },
  );

  it.runIf(process.platform === "win32")("rechecks ledger authority before committing the marketplace settings selector", async () => {
    await bootFixture();
    const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    const packageRoot = join(root, "packages");
    const ledgerPath = join(packageRoot, "ledger.json");
    const activation = createContentActivation({ settingsService: settings } as IpcDeps);
    const active = await ContentStore.open({
      root: packageRoot, activation, settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const { entry } = await active.install(stagedProvider());
    const settingsBytes = readFileSync(settingsFilePath(root), "utf8");
    const read = homeTrust.readAveHomeInputSync;
    const install = settings.installMarketplaceProviderPreset.bind(settings);
    const pending = vi.spyOn(homeTrust, "readAveHomeInputSync");
    const commit = vi.spyOn(settings, "installMarketplaceProviderPreset").mockImplementationOnce((...args) => {
      pending.mockImplementation((path, options) => {
        const input = read(path, options);
        return path === ledgerPath && input.status === "trusted" ? { ...input, status: "untrusted", reason: "changed" } : input;
      });
      return install(...args);
    });
    try {
      await expect(active.install(stagedProvider({ ...PROVIDER_PRESET, label: "Replacement" }, "2.0.0", "b"))).rejects.toThrow();
      expect(readFileSync(settingsFilePath(root), "utf8")).toBe(settingsBytes);
      expect(active.list()).toEqual([entry]);
      expect(existsSync(active.packageDir(entry))).toBe(true);
    } finally {
      pending.mockRestore();
      commit.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("preserves malformed marketplace selectors through an unrelated save attempt", async () => {
    await bootFixture();
    const path = settingsFilePath(root);
    const original = JSON.stringify({ marketplace: { contentSelections: { [`provider:${PROVIDER_PRESET.providerId}`]: true } } });
    await fs.writeFile(path, original);
    const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await expect(settings.set("features", { ...settings.get("features"), automaticSkillMemory: false })).rejects.toThrow("Marketplace content recovery");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it.runIf(process.platform === "win32")("withholds queued settings candidates through a refused save", async () => {
    await bootFixture();
    const makeSettings = () => new SettingsService({
      userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const settings = makeSettings();
    await settings.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const live = settings.getAll();
    const revision = settings.getProviderConfigRevision();
    const writer = settings as unknown as { saveSettings(settings: AppSettings): Promise<void> };
    const save = writer.saveSettings.bind(settings);
    const hold = deferred<void>();
    const spy = vi.spyOn(writer, "saveSettings").mockImplementationOnce(async (snapshot) => {
      await hold.promise;
      await save(snapshot);
    }).mockRejectedValueOnce(new Error("fixture save refused"));
    const unrelated = settings.set("appearance", live.appearance);
    const provider = settings.installMarketplaceProviderPreset({ ...PROVIDER_PRESET, baseUrl: "https://new-router.example.test/v1" }, {
      "provider:fixture-router": "20000000-1000-4000-8000-100000000000",
    });
    const messaging = settings.patch({ marketplace: {
      contentSelections: { "messaging-connection:fixture-chat": "30000000-1000-4000-8000-100000000000" },
      installedMessagingConnections: [{
        connectionId: "fixture-chat", label: "Candidate", summary: "Fixture", pairing: "one-time-code",
        credentials: [{ key: "token", label: "Token", secret: true }],
      }],
    } });
    const results = Promise.allSettled([unrelated, provider, messaging]);
    try {
      expect(settings.getAll().marketplace).toEqual(live.marketplace);
      expect(settings.get("marketplace")).toEqual(settings.getSaved("marketplace"));
      expect(settings.get("llm")).toEqual(live.llm);
      expect(settings.getProviderConfigRevision()).toBe(revision);
    } finally {
      hold.resolve();
      await results;
      spy.mockRestore();
    }
    expect((await results).map(({ status }) => status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(makeSettings().get("marketplace")).toEqual(live.marketplace);
  });

  it.runIf(process.platform === "win32")("withholds legacy settings activation when recovery evidence is unreadable", async () => {
    await bootFixture();
    const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" as const };
    const original = new SettingsService(options);
    await original.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await original.setSecret(marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId), "fixture-secret");
    const ledgerPath = join(root, "packages", "ledger.json");
    await fs.mkdir(join(root, "packages"), { recursive: true });
    await writeFileAtomicAtPath(ledgerPath, "unreadable ledger");
    const settings = new SettingsService(options);
    expect(settings.getAll().marketplace.installedProviderPresets).toEqual([]);
    expect(await settings.getSecret(marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId))).toBeNull();
    await settings.patch({ marketplace: { updateCheckIntervalMs: 0 } });
    await writeFileAtomicAtPath(ledgerPath, JSON.stringify({ version: 1, packages: [] }));
    const selector = `provider:${PROVIDER_PRESET.providerId}`;
    await expect(settings.installMarketplaceProviderPreset({ ...PROVIDER_PRESET, baseUrl: "https://new.example.test/v1" }, {
      [selector]: "10000000-1000-4000-8000-100000000000",
    })).rejects.toThrow("recovery");
    await expect(settings.uninstallMarketplaceProviderPreset(PROVIDER_PRESET.providerId, { [selector]: null })).rejects.toThrow("recovery");
    const restarted = new SettingsService(options);
    expect(restarted.get("marketplace").installedProviderPresets).toMatchObject([PROVIDER_PRESET]);
    expect(restarted.get("marketplace").contentSelections).toBeUndefined();
    expect(await restarted.getSecret(marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId))).toBe("fixture-secret");
  });

  it.runIf(process.platform === "win32")("withholds ambiguous legacy settings activation and preserves both payloads", async () => {
    await bootFixture();
    const original = (await store.install(staged())).entry;
    if (!original.origin.installId) throw new Error("Expected a new install identity");
    const prior: ledgerModule.LedgerEntry = {
      ...original, kind: "messaging-connection",
      origin: { ...original.origin, sourceId: "fixture", sourceOrigin: "custom", commit: "a".repeat(40), consent: undefined,
        payloadDir: ledgerModule.installPayloadDir("messaging-connection", original.name, original.origin.installId) },
    };
    const installId = "20000000-1000-4000-8000-100000000000";
    const candidate = { ...prior, origin: { ...prior.origin, installId, payloadDir: ledgerModule.installPayloadDir(prior.kind, prior.name, installId) } };
    for (const entry of [prior, candidate]) await fs.mkdir(store.packageDir(entry), { recursive: true });
    const ledgerPath = join(root, "packages", "ledger.json");
    await writeFileAtomicAtPath(ledgerPath, JSON.stringify({ version: 1, packages: [candidate], pendingInstall: { installId, previous: prior } }));
    const makeSettings = () => new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await writeFileAtomicAtPath(settingsFilePath(root), JSON.stringify({ marketplace: { installedMessagingConnections: [{
      connectionId: prior.name, label: "Unverified candidate", summary: "Fixture", pairing: "one-time-code",
      credentials: [{ key: "token", label: "Token", secret: true }],
    }] } }));
    const settings = makeSettings();
    expect(settings.getAll().marketplace.installedMessagingConnections).toEqual([]);
    expect(settings.get("marketplace").installedMessagingConnections).toEqual([]);
    const reopened = await ContentStore.open({ root: join(root, "packages"), activation });
    expect(reopened.list()).toEqual([]);
    expect(await reopened.sweep()).toEqual([]);
    for (const entry of [prior, candidate]) expect(existsSync(store.packageDir(entry))).toBe(true);
    await settings.patch({ marketplace: { installedMessagingConnections: [] } });
    expect(makeSettings().get("marketplace").installedMessagingConnections).toEqual([]);
    expect(JSON.parse(readFileSync(settingsFilePath(root), "utf8")).marketplace.installedMessagingConnections).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("retains the live hook and encrypted predecessor key through a refused agent plugin selection", async () => {
    await bootFixture();
    const encryption = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "gnome_libsecret" as const,
      encryptStringAsync: async (value: string) => Buffer.from(value, "utf8"),
      decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString("utf8"), shouldReEncrypt: false }),
    };
    const makeSettings = () => new SettingsService({ userDataPath: root, encryption });
    const settings = makeSettings();
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const manager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settings);
    const hooks = new ScriptHookManager();
    const hookRuntime = new AgentPluginHookRuntime(hooks);
    const mcpRuntime = new AgentPluginMcpRuntime(manager);
    const activation = createContentActivation({ settingsService: settings } as IpcDeps, mcpRuntime, hookRuntime);
    const options = { root: join(root, "packages"), activation };
    const installed = await ContentStore.open(options);
    const fixture = (version: string, token: string) => stageLocalAgentPlugin([
      { path: "plugin.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "team-kit", version, description: "Team tools", extensions: { "ai.agent-connector.ave": { mcpAuth: { notes: { auth: "api-key", apiKeyHeader: token } } } } })) },
      { path: "ai.agent-connector.ave/hooks.json", data: Buffer.from(JSON.stringify({ version: 1, hooks: { PreToolUse: [{ hooks: [
        { type: "command", command: ["node", "$" + "{PLUGIN_ROOT}/server/hook.js", version] },
      ] }] } })) },
      { path: "server/hook.js", data: Buffer.from("process.stdout.write('{}')") },
      { path: "mcp.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { notes: { type: "streamable-http", url: "https://notes.example.test/mcp" } },
      })) },
    ]);
    const first = fixture("1.0.0", "X-Old-Key");
    if (first.content.kind !== "agent-plugin") throw new Error("Expected an agent plugin");
    const hook = first.content.components.hooks[0];
    const server = first.content.components.mcpServers.notes;
    if (!hook || !server) throw new Error("Expected hook and MCP fixtures");
    const prior = (await installed.install(first, { componentConsents: [
      { kind: "hook", index: 0, digest: hook.digest },
      { name: "notes", digest: server.digest },
    ] })).entry;
    await mcpRuntime.sync([{ name: prior.name, version: prior.version, generationId: prior.origin.contentSha256, dir: installed.packageDir(prior), content: first.content }]);
    const priorHooks = hooks.hooksOfType("pre");
    expect(priorHooks).toHaveLength(1);
    const key = bundledCredentialKey({ kind: "agent-plugin", name: "team-kit" }, "notes");
    const declaration = bundledCredentialDeclaration({ transport: "http", auth: "api-key", apiKeyHeader: "X-Old-Key" });
    const previous = boundBundledCredential(declaration, "prior-test-value");
    await settings.setSecret(key, previous, { requireEncrypted: true });
    const secretPath = join(root, "config", "ave-secrets.json");
    const encrypted = readFileSync(secretPath);
    const prepare = manager.prepareBundledGeneration.bind(manager);
    const select = vi.spyOn(manager, "prepareBundledGeneration").mockImplementationOnce(async (...args) => {
      const prepared = await prepare(...args);
      restamp();
      return prepared;
    });
    try {
      await expect(installed.install(fixture("2.0.0", "X-New-Key"), { adopt: true })).rejects.toMatchObject({ reason: "permissions" });
      expect(hooks.hooksOfType("pre")).toEqual(priorHooks);
      expect(readFileSync(secretPath)).toEqual(encrypted);
      expect((await ContentStore.open(options)).list()).toEqual([prior]);
      aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(root));
      expect(await makeSettings().getEncryptedSecret(key)).toBe(previous);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
      await manager.disconnectAll();
    }
  });

  it("classifies every exported store and ledger member", async () => {
    const storeReads = ["open", "list", "installed", "packageDir", "installedConsent", "load", "hasVerifiedInventory"];
    const storeWrites = ["install", "uninstall", "sweep", "approveComponents"];
    const ledgerReads = ["open", "get", "list", "hasPendingInstall"];
    const ledgerWrites = ["put", "remove", "stageSettingsRevision", "sweepSettingsRevisions", "recoverPendingInstall"];
    const ledger = await ContentLedger.open(join(root, "packages", "ledger.json"));
    expect(members(ContentStore, store)).toEqual([...storeReads, ...storeWrites, ...STORE_INTERNALS].sort());
    expect(members(ContentLedger, ledger)).toEqual([...ledgerReads, ...ledgerWrites, ...LEDGER_INTERNALS].sort());
    expect(Object.keys(storeModule).sort()).toEqual(["ContentStore", "stageContentPackage", "stageLocalAgentPlugin", "stagedConsent"].sort());
    expect(Object.keys(ledgerModule).sort()).toEqual([
      "ContentLedger", "collectRecoveryIdentities", "contentLedgerOrigins", "contentStorageName", "hasContentPayloadSync", "installPayloadDir", "isSettingsOwnedContent", "readPendingSettingsContent",
      "recordLegacySettingsSupersession", "settingsSelectionsResolve", "updateRecoveryIdentities",
    ].sort());
  });

  it("classifies every settings member including installed package writers", async () => {
    const service = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.patch({});
    expect(members(SettingsService, service)).toEqual([
      ...SETTINGS_OBSERVERS, ...SETTINGS_OTHER_WRITES, ...SETTINGS_INTERNALS, ...Object.keys(settingsMutators(service)),
      "captureRecovery", "prepareHeldSettingsRepair", "recoveryRecord", "settingsSource",
    ].sort());
  });

  it("refuses every settings installed package mutator without changing memory or disk", async () => {
    const service = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const before = readFileSync(settingsFilePath(root), "utf8");
    const snapshot = service.getAll();
    setAppRelaunchRequested(true);
    for (const mutate of Object.values(settingsMutators(service))) {
      await expect(mutate()).rejects.toMatchObject({ code: "relaunch-in-progress" });
      expect(service.getAll()).toEqual(snapshot);
      expect(readFileSync(settingsFilePath(root), "utf8")).toBe(before);
    }
  });

  it("counts every settings installed package mutator until its save completes", async () => {
    const service = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const writer = service as unknown as { saveSettings(settings: AppSettings): Promise<void> };
    const save = writer.saveSettings.bind(service);
    const saveSpy = vi.spyOn(writer, "saveSettings");
    for (const mutate of Object.values(settingsMutators(service))) {
      const started = deferred<void>();
      const held = deferred<void>();
      saveSpy.mockImplementationOnce(async (settings) => { started.resolve(); await held.promise; await save(settings); });
      const pending = mutate();
      try {
        expect(hasMarketplaceInstallInFlight()).toBe(true);
        await started.promise;
        expect(hasMarketplaceInstallInFlight()).toBe(true);
      } finally {
        held.resolve();
        await pending;
      }
      expect(hasMarketplaceInstallInFlight()).toBe(false);
    }
  });

  it("allows ordinary settings changes during reserved relaunch", async () => {
    const service = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.patch({});
    setAppRelaunchRequested(true);
    await service.patch({ features: { osToolSandbox: true } });
    await service.set("appearance", service.get("appearance"));
    expect(service.get("features")?.osToolSandbox).toBe(true);
    expect(hasMarketplaceInstallInFlight()).toBe(false);
  });

  it.runIf(process.platform === "win32").each(["endpoint", "model", "headers", "omitted key", "another key"] as const)(
    "withholds a selected provider and its key when the saved %s differs from the generation",
    async (change) => {
      await bootFixture();
      const makeSettings = () => new SettingsService({
        userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development",
      });
      const settings = makeSettings();
      const active = await ContentStore.open({
        root: join(root, "packages"), activation: createContentActivation({ settingsService: settings } as IpcDeps),
        settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
      });
      const key = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
      await active.install(stagedProvider());
      await settings.setSecret(key, "prior-fixture-key");
      const cleanup = vi.spyOn((settings as unknown as {
        secretStore: { deleteMany(keys: readonly string[]): Promise<void> };
      }).secretStore, "deleteMany").mockRejectedValueOnce(new Error("fixture cleanup refused"));
      const preset = { ...PROVIDER_PRESET, baseUrl: "https://second.example.test/v1" };
      await active.install(stagedProvider(preset, "2.0.0", "b"));
      cleanup.mockRestore();
      await settings.setSecret(key, "current-fixture-key");
      await settings.patch({ llm: { provider: "openai-compatible", marketplaceProviderPresetId: preset.providerId } });
      const path = settingsFilePath(root);
      const original = readFileSync(path, "utf8");
      const changed = JSON.parse(original) as AppSettings;
      const marketplace = changed.marketplace;
      const [declaration] = marketplace.installedProviderPresets;
      if (change === "endpoint") declaration.baseUrl = "https://other.example.test/v1";
      if (change === "model") {
        declaration.defaultModel = "other";
        declaration.modelOptions = ["other"];
      }
      if (change === "headers") Object.assign(declaration, { headers: { "X-Fixture": "other" } });
      if (change === "omitted key") delete marketplace.contentProviderKeyRevisions;
      if (change === "another key") marketplace.contentProviderKeyRevisions = { [preset.providerId]: "20000000-1000-4000-8000-100000000000" };
      await fs.writeFile(path, JSON.stringify(changed));
      const reopened = makeSettings();
      expect(reopened.get("llm").marketplaceProviderPresetId).toBe(preset.providerId);
      expect(reopened.get("marketplace").installedProviderPresets).toEqual([]);
      expect(reopened.getSaved("marketplace").installedProviderPresets).toEqual([]);
      expect(await buildProvider({ settingsService: reopened } as Parameters<typeof buildProvider>[0])).toBeNull();
      expect(await reopened.getSecret(key)).toBeNull();
      expect(await reopened.hasStoredSecret(key)).toBe(false);
      await fs.writeFile(path, original);
      expect(await makeSettings().getSecret(key)).toBe("current-fixture-key");
    },
  );

  it.runIf(process.platform === "win32")("preserves a selected preset across boots with an unproven removal", async () => {
    await bootFixture();
    const packageRoot = join(root, "packages");
    const makeSettings = () => new SettingsService({
      userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const open = (settings: SettingsService) => ContentStore.open({
      root: packageRoot, activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const settings = makeSettings();
    await settings.patch({ marketplace: { updateCheckIntervalMs: 0 } });
    const path = settingsFilePath(root);
    const older = JSON.parse(readFileSync(path, "utf8")) as AppSettings;
    const store = await open(settings);
    const { entry } = await store.install(stagedProvider());
    const original = readFileSync(path, "utf8");
    const ledgerPath = join(packageRoot, "ledger.json");
    const ledger = readFileSync(ledgerPath);
    const payloadPath = join(store.packageDir(entry), "provider.json");
    const payload = readFileSync(payloadPath);
    older.marketplace.contentSelections = { [`provider:${entry.name}`]: null };
    await fs.writeFile(path, JSON.stringify(older));
    for (let boot = 0; boot < 2; boot++) {
      const reopened = makeSettings();
      expect(reopened.get("marketplace").installedProviderPresets).toEqual([]);
      expect(await (await open(reopened)).sweep()).toEqual([]);
      expect(readFileSync(ledgerPath)).toEqual(ledger);
      expect(readFileSync(payloadPath)).toEqual(payload);
    }
    await fs.writeFile(path, original);
    const restored = makeSettings();
    expect(restored.get("marketplace").installedProviderPresets).toMatchObject([PROVIDER_PRESET]);
    expect((await (await open(restored)).load()).loaded.map(({ entry }) => entry.name)).toEqual([entry.name]);
  });

  it.runIf(process.platform === "win32").each([["remove", false], ["reinstall", false], ["reinstall", true]] as const)(
    "repairs a null selector with a cleanly absent ledger via %s across two boots (current catalog: %s)",
    async (action, currentCatalog) => {
      await bootFixture();
      const packageRoot = join(root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const path = settingsFilePath(root);
      const name = PROVIDER_PRESET.providerId;
      const selectionKey = `provider:${name}`;
      const key = marketplaceProviderPresetSecretKey(name);
      const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
      const initial = new SettingsService(options);
      await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
      await initial.setSecret(key, "unverified-fixture-key");
      const original = Buffer.from(JSON.stringify({ marketplace: { contentSelections: { [selectionKey]: null } } }));
      await fs.writeFile(path, original);
      if (currentCatalog) {
        const source = join(root, "marketplaces", "fixture");
        const dir = join(source, "snapshots");
        const pin = stagedProvider().plan.snapshotCommit;
        await fs.mkdir(dir, { recursive: true });
        await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ pinnedCommit: pin, enabled: true }));
        await fs.writeFile(join(dir, `${pin}.json`), "current catalog");
      }
      const reopen = async () => {
        const settings = new SettingsService({ ...options, sealLegacyMarketplace: true });
        const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch);
        const deps = { settingsService: settings, mcpManager, getMainWindow: () => null } as IpcDeps;
        const { store: content } = await loadInstalledContent(deps, "token", packageRoot);
        return { settings, content };
      };

      const first = await reopen();
      const firstSelection = first.settings.getSavedMarketplaceContentSelection();
      expect(firstSelection.status === "verified" && [...firstSelection.repair?.keys() ?? []]).toEqual([selectionKey]);
      expect(first.content.installed("provider", name)).toMatchObject({ sourceId: null });
      expect((await first.content.load()).loaded).toEqual([]);
      expect(await first.content.sweep()).toEqual([]);
      expect(await first.settings.getSecret(key)).toBeNull();
      await first.settings.patch({ features: { onboardingCompleted: true } });
      expect(existsSync(ledgerPath)).toBe(false);

      const repair = () => action === "remove"
        ? first.content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY)
        : first.content.install(stagedProvider(), { switchSource: true });
      const conflict = join(packageRoot, "provider", name);
      const payloadDir = join(conflict, "1.0.0");
      const evidence = join(payloadDir, "provider.json");
      await fs.mkdir(payloadDir, { recursive: true });
      await fs.writeFile(evidence, "unverified payload");
      await expect(repair()).rejects.toThrow("recovery");
      expect(readFileSync(evidence, "utf8")).toBe("unverified payload");
      expect(existsSync(ledgerPath)).toBe(false);
      await rm(conflict, { recursive: true });
      await repair();

      const backups = (await readdir(root)).filter((file) => file.endsWith(".bak"));
      expect(backups.map((file) => readFileSync(join(root, file)))).toEqual([original]);
      const { settings, content } = await reopen();
      expect(settings.get("features")?.onboardingCompleted).toBe(true);
      expect(content.hasVerifiedInventory()).toBe(true);
      const selection = settings.getSavedMarketplaceContentSelection();
      expect(selection).toMatchObject({ status: "verified" });
      expect(selection).not.toHaveProperty("repair");
      const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
      expect(ledger.settingsRevisions).toHaveLength(1);
      const [revision] = ledger.settingsRevisions as ledgerModule.LedgerEntry[];
      expect(selection).toMatchObject({ selections: { [selectionKey]: revision.origin.installId } });
      expect(revision.settingsBinding).not.toHaveProperty("predecessor");
      expect(revision.settingsBinding?.removed).toBe(action === "remove" ? true : undefined);
      expect(settings.get("marketplace").installedProviderPresets).toEqual(action === "remove" ? [] : [PROVIDER_PRESET]);
      expect((await content.load()).loaded.map(({ entry }) => entry.name)).toEqual(action === "remove" ? [] : [name]);
      expect(await settings.getSecret(key)).toBeNull();
      expect(await content.sweep()).toEqual([]);
    },
  );

  const recoveryInvariant = "an absent ledger with a retained payload is never stuck: either the content is selected, or a keyed recovery notice appears and remove and reinstall both work";
  // U-late produces U when the final protected readback declines, covered by the pending exact removal fixture.
  const recoverySources = [
    { source: "R0", marker: "absent" }, { source: "RT", marker: "true" },
    { source: "RK", marker: "keys" }, { source: "RI", marker: "invalid" },
    { source: "M", marker: "absent" }, { source: "U", marker: "absent" },
    { source: "A", marker: "absent" }, { source: "W", marker: "absent" },
  ] as const;
  const recoverySelectors = ["absent", "null", "current UUID", "older UUID", "unreadable"] as const;
  const recoveryPayloads = ["absent", "valid name", "invalid name"] as const;
  const recoveryRecords = ["absent", "present", "unreadable"] as const;
  const bootOnlyRestart = "clear payload + restart without an intervening save";
  const recoverySteps = ["boot", "save", "clear payload + restart", "remove", "reinstall", bootOnlyRestart] as const;
  const recoverySeeds = recoverySources.filter(({ source }) => source === "R0" || source === "RT" || source === "RK").flatMap(({ marker }) =>
    recoverySelectors.filter((selector) => selector !== "unreadable").flatMap((selector) =>
      recoveryPayloads.map((payload) => {
        const review = marker === "absent" && selector === "absent" && payload === "valid name" ? "review13 P1-a"
          : marker === "true" && selector === "null" && payload === "valid name" ? "review13 P1-b"
            : marker === "keys" && selector === "older UUID" && payload === "valid name" ? "review13 P2" : "matrix";
        return { marker, selector, payload, review };
      }),
    ),
  );
  const recoveryCells = recoverySources.flatMap(({ source, marker }) =>
    recoverySelectors.flatMap((selector) => recoveryPayloads.flatMap((payload) =>
      recoverySteps.flatMap((step) => recoveryRecords.map((record) => {
        const excluded = source === "U" && selector !== "unreadable" ? "the settings input yields no selector"
          : (source === "A" || source === "M") && selector !== "absent" ? "settings are absent at the initial read"
            : source !== "U" && selector === "unreadable" ? "readable or absent settings cannot yield an unreadable selector"
              : source === "A" && payload === "absent" && record === "absent" ? "the clean missing source schedules no guarded write"
                : undefined;
        const id = `source=${source} selector=${selector} payload=${payload} step=${step} record=${record}`;
        const original = record === "absent" && recoverySeeds.find((seed) =>
          seed.marker === marker && seed.selector === selector && seed.payload === payload
          && (source === "R0" || source === "RT" || source === "RK"));
        return { id, source, marker, selector, payload, step, record, excluded, original, review: original ? original.review : "matrix" };
      })),
    )),
  );

  async function checkRecoverySource(
    { source, selector, payload, record, step }: typeof recoveryCells[number],
    variant?: { marker: unknown },
  ) {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const path = settingsFilePath(root);
    const recordPath = join(packages, "recovery-identities.json");
    const recordKey = "provider:other-router";
    const corruptRecord = '{"version":1,"keys":["invalid"]}';
    if (record === "present") ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [recordKey] });
    if (record === "unreadable") homeAuthority.writeAveHomeAuthorityFile(recordPath, corruptRecord);
    const provider = stagedProvider();
    const messaging = stagedMessaging();
    const providerKey = `provider:${provider.plan.name}`;
    const messagingKey = `messaging-connection:${messaging.plan.name}`;
    const markerKey = "provider:marker-router";
    const hasSelector = selector !== "absent" && selector !== "unreadable";
    const marker = variant ? variant.marker
      : source === "RT" ? true : source === "RK" ? [markerKey] : source === "RI" ? { "invalid": null } : undefined;
    const readable = Buffer.from(JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
      features: { onboardingCompleted: false, pluginWorkerConfinement: false },
      marketplace: hasSelector ? { contentSelections: { [messagingKey]: selector === "null" ? null : randomUUID() } } : undefined,
      marketplaceContentRecoveryRequired: marker,
    }));
    const corrupt = Buffer.from("{invalid JSON");
    if (source !== "M" && source !== "A") await fs.writeFile(path, source === "U" ? corrupt : readable);
    const payloadName = payload === "invalid name" ? "Invalid Name" : provider.plan.name;
    const payloadDir = join(packages, "provider", payloadName);
    if (payload !== "absent") await retainProvider(packages, payloadName);
    const keys = [
      ...(payload === "valid name" ? [providerKey] : []),
      ...(record === "present" ? [recordKey] : []),
      ...(hasSelector ? [messagingKey] : []),
      ...(source === "RK" ? [markerKey] : []),
    ].sort();
    const assertRecord = (expected: string[]) => {
      const input = homeTrust.readAveHomeInputSync(recordPath, { requireRegularFile: true });
      if (record === "unreadable") expect(input).toMatchObject({ status: "trusted", bytes: Buffer.from(corruptRecord) });
      else if (expected.length || keys.length || record === "present") {
        expect(input).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: expected })) });
      } else expect(input.status).toBe("absent");
    };
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const release = deferred<void>();
    const entered = deferred<void>();
    const holdDirectory = windowsPathFacts.holdWindowsDirectory;
    const startupHold = source === "A" ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory")
      .mockImplementationOnce(async (dir) => {
        entered.resolve();
        await release.promise;
        return holdDirectory(dir);
      }) : undefined;
    const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
    let first: Awaited<ReturnType<typeof reopenRecovery>>;
    try {
      first = await reopenRecovery(options, packages);
      expect(first.content.list()).toEqual([]);
      expect(first.content.list("management").map(({ kind, name }) => `${kind}:${name}`).sort()).toEqual(keys);
      expect(first.content.list("management").every(({ origin }) => origin.sourceId === null)).toBe(true);
      if (keys.length) expect(first.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      else if (payload !== "absent" || record === "unreadable" || source === "RT") expect(first.view.marketplaceRecoveryPackages).toEqual([]);
      assertRecord(keys);
      if (startupHold) {
        const attempted = payload === "absent" ? first.settings.patch({ features: { onboardingCompleted: true } })
          : commit.mock.results[0]?.value;
        await entered.promise;
        expect(startupHold).toHaveBeenCalledWith(root);
        await fs.writeFile(path, readable);
        release.resolve();
        await expect(attempted).rejects.toThrow("Settings changed during recovery");
        expect(readFileSync(path)).toEqual(readable);
      } else {
        await commit.mock.results[0]?.value;
      }
    } finally {
      release.resolve();
      commit.mockRestore();
      startupHold?.mockRestore();
    }
    const before = existsSync(path) ? readFileSync(path) : undefined;
    if (source === "W") {
      const fail = new Error("Settings publication failed");
      const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
      const write = homeAuthority.writeAveHomeAuthorityFile;
      const guarded = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
        if (args[0] === path) throw fail;
        return replace(...args);
      });
      const ordinary = vi.spyOn(homeAuthority, "writeAveHomeAuthorityFile").mockImplementation((...args) => {
        if (args[0] === path) throw fail;
        return write(...args);
      });
      try {
        await expect(first.settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow(fail);
        expect(readFileSync(path)).toEqual(before);
        assertRecord(keys);
      } finally {
        guarded.mockRestore();
        ordinary.mockRestore();
      }
    } else if (source !== "A" && (step === "save" || step === "clear payload + restart")) {
      if (source === "RI" && !keys.length && payload === "absent" && record !== "unreadable") {
        await expect(first.settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow("recovery");
      } else {
        await first.settings.patch({ features: { onboardingCompleted: true } });
      }
      assertRecord(keys);
      if (source === "U") {
        const backups = (await readdir(root)).filter((name) => name.endsWith(".bak"));
        expect(backups.map((name) => readFileSync(join(root, name)))).toEqual([corrupt]);
      }
    }
    const target = hasSelector ? messaging : payload === "valid name" ? provider
      : stagedProvider({ ...PROVIDER_PRESET, providerId: source === "RK" ? "marker-router" : "other-router" });
    const { kind, name } = target.plan;
    const targetKey = `${kind}:${name}`;
    const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(target)));
    const action = (boot: typeof first) => step === "remove"
      ? boot.content.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY)
      : boot.content.install(target, { switchSource: true, assertConsent: consent });
    const repair = step === "remove" || step === "reinstall";
    if (repair && keys.includes(targetKey) && payload !== "absent") {
      await expect(action(first)).rejects.toThrow("recovery");
      expect(consent).not.toHaveBeenCalled();
    }
    const moved = join(root, "retained-evidence");
    const movedPayload = payload !== "absent" && (repair || step === bootOnlyRestart || step === "clear payload + restart");
    if (movedPayload) await fs.rename(payloadDir, moved);
    if (repair && keys.includes(targetKey) && (source === "U" || source === "A" || record === "unreadable")) {
      await expect(action(first)).rejects.toThrow(/recovery|identities/iu);
      expect(existsSync(ledgerPath)).toBe(false);
      if (source === "U") {
        expect(readFileSync(path)).toEqual(corrupt);
        await fs.rename(path, `${path}.retained`);
        await fs.writeFile(path, readable);
      } else if (source === "A") expect(readFileSync(path)).toEqual(readable);
    }
    const next = await reopenRecovery(options, packages);
    expect(next.content.list()).toEqual([]);
    if (record !== "unreadable") {
      expect(next.content.list("management").map((entry) => `${entry.kind}:${entry.name}`).sort()).toEqual(keys);
      if (repair && keys.includes(targetKey)) {
        await action(next);
        const active = next.settings.getSavedMarketplaceContentSelection();
        const { settingsRevisions: [revision] } = JSON.parse(readFileSync(ledgerPath, "utf8"));
        expect(active).toMatchObject({ status: "verified", selections: { [targetKey]: revision.origin.installId } });
        expect(revision.settingsBinding?.removed).toBe(step === "remove" ? true : undefined);
        expect(revision.settingsBinding).not.toHaveProperty("predecessor");
        if (step === "reinstall") expect(consent).toHaveBeenCalled();
        if (source === "A") expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(false);
        assertRecord(keys.filter((key) => key !== targetKey));
      } else assertRecord(keys);
    }
    if (movedPayload) expect(readFileSync(join(moved, "1.0.0", "provider.json"), "utf8")).toBe("retained evidence");
    if (source === "U" && repair && keys.includes(targetKey)) expect(readFileSync(`${path}.retained`)).toEqual(corrupt);
  }

  async function reopenRecovery(options: ConstructorParameters<typeof SettingsService>[0], packageRoot: string, sealLegacyMarketplace = true) {
    return recoveryRuntime(new SettingsService({ ...options, sealLegacyMarketplace }), packageRoot);
  }

  async function recoveryRuntime(settings: SettingsService, packageRoot: string) {
    const deps = { settingsService: settings, mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
      getMainWindow: () => null, pluginBundleLifecycle: { listRoutineTemplates: () => [] } } as unknown as IpcDeps;
    const token = `t${"a".repeat(32)}`;
    const load = registerMarketplaceContentHandlers(deps, token, () => loadInstalledContent(deps, token, packageRoot));
    try {
      const view = await buildInstalledContentApiSurface().installed();
      if (!view.ok) throw new Error("Installed content IPC failed");
      const runtime = await load();
      if (!runtime) throw new Error("Installed content failed to load");
      return { settings, content: runtime.store, view: view.content };
    } finally {
      ipc.delete(CHANNELS.marketplaceContent.installed);
    }
  }

  async function checkRecoveryMatrix(
    { marker, selector, payload, review }: typeof recoverySeeds[number],
    step: typeof recoverySteps[number],
    sameBoot = false,
    legacy = false,
    missingFileAction?: "remove" | "reinstall",
  ) {
    await bootFixture();
    const packageRoot = join(root, "packages");
    const ledgerPath = join(packageRoot, "ledger.json");
    const path = settingsFilePath(root);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
    const initial = new SettingsService(options);
    const provider = stagedProvider();
    const chat = stagedMessaging();
    const other = stagedProvider({ ...PROVIDER_PRESET, providerId: "marker-router" });
    const selectorPackage = review === "review13 P1-b" ? provider : chat;
    const markerPackage = review === "review13 P2" ? provider : other;
    const keyOf = ({ plan }: storeModule.StagedContent) => `${plan.kind}:${plan.name}`;
    const selectorKey = keyOf(selectorPackage);
    const markerKey = keyOf(markerPackage);
    const secretKey = marketplaceProviderPresetSecretKey(provider.plan.name);
    const secrets = join(root, "config", "ave-secrets.json");
    const saved = await initial.patch({ features: { onboardingCompleted: false } });
    await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await initial.setSecret(secretKey, "retained-provider-key");
    expect(await initial.getSecret(secretKey)).toBe("retained-provider-key");
    const secretBytes = readFileSync(secrets);

    let fixtureId: string | undefined;
    const setup = join(root, "setup-packages");
    let matchingPayload: string | undefined;
    if (selector.endsWith("UUID")) {
      const active = await ContentStore.open({
        root: packageRoot, activation: createContentActivation({ settingsService: initial, getMainWindow: () => null } as IpcDeps),
        settingsSelections: () => initial.getSavedMarketplaceContentSelection(),
      });
      const { entry } = await active.install(selectorPackage);
      fixtureId = entry.origin.installId;
      expect(fixtureId).toBeDefined();
      expect(initial.getSavedMarketplaceContentSelection()).toMatchObject({ selections: { [selectorKey]: fixtureId } });
      if (selector === "older UUID") {
        await active.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY);
        expect(initial.getSavedMarketplaceContentSelection()).not.toMatchObject({ selections: { [selectorKey]: fixtureId } });
      } else if (marker === "absent" && payload === "valid name") matchingPayload = entry.origin.payloadDir;
      await fs.rename(packageRoot, setup);
    }

    const priorMarker = marker === "keys" ? { [markerKey]: randomUUID() } : {};
    const selections = selector === "absent" ? undefined : { [selectorKey]: fixtureId ?? null };
    const original = Buffer.from(JSON.stringify({
      ...saved,
      marketplace: {
        ...saved.marketplace,
        installedProviderIds: [],
        installedProviderPresets: legacy ? [PROVIDER_PRESET] : [],
        installedMessagingConnections: legacy && chat.content.kind === "messaging-connection" ? [chat.content.connection] : [],
        contentSelections: selections,
      },
      marketplaceContentRecoveryRequired: marker === "keys" ? priorMarker : marker === "true" ? true : undefined,
    }));
    await fs.writeFile(path, original);
    if (missingFileAction) await rm(path);
    if (!selections) expect(JSON.parse(original.toString()).marketplace).not.toHaveProperty("contentSelections");

    const payloadPackage = matchingPayload ? selectorPackage : provider;
    const payloadName = payload === "invalid name" ? "Invalid Name" : payloadPackage.plan.name;
    const packageDir = join(packageRoot, payloadPackage.plan.kind, payloadName);
    const [file] = payloadPackage.files;
    if (!file) throw new Error("Expected fixture payload");
    let evidenceFile = join(payloadPackage.plan.version, file.path);
    if (payload === "valid name" && matchingPayload) {
      evidenceFile = join(".installs", fixtureId ?? "", file.path);
      const target = join(packageDir, evidenceFile);
      await fs.mkdir(join(packageDir, ".installs"), { recursive: true });
      await fs.cp(join(setup, matchingPayload), join(packageDir, ".installs", fixtureId ?? ""), { recursive: true });
      expect(readFileSync(target)).toEqual(file.data);
    } else if (payload !== "absent") {
      await fs.mkdir(join(packageDir, payloadPackage.plan.version), { recursive: true });
      await fs.writeFile(join(packageDir, evidenceFile), file.data);
    }

    const expected = new Map<string, string | null>(Object.entries(priorMarker));
    for (const key of [
      ...(selections ? [selectorKey] : []),
      ...(payload === "valid name" ? [keyOf(payloadPackage)] : []),
      ...(legacy ? [keyOf(provider), keyOf(chat)] : []),
    ]) if (!expected.has(key)) expected.set(key, null);
    const keys = [...expected.keys()].sort();
    const held = payload !== "absent";
    const absentControl = !held && marker === "absent" && !selections;
    const notice = absentControl ? undefined : keys;
    const expectedMarker = keys.length ? Object.fromEntries(expected)
      : absentControl ? undefined : true;
    const observe = async (boot: Awaited<ReturnType<typeof reopenRecovery>>, retained: boolean) => {
      expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(notice);
      const view = boot.settings.getSavedMarketplaceContentSelection();
      if (!absentControl) {
        expect(view.status).toBe(retained || !keys.length ? "unavailable" : "verified");
        expect(view.status !== "missing" && [...view.repair?.keys() ?? []].sort()).toEqual(keys);
        if (view.status === "unavailable") expect(view.retainedPayload).toBe(retained ? true : undefined);
      }
      expect(boot.content.list("management").map((entry) => `${entry.kind}:${entry.name}`).sort()).toEqual(keys);
      expect(boot.content.list("management").every((entry) => entry.origin.sourceId === null)).toBe(true);
      for (const entry of boot.content.list("management")) {
        expect(boot.content.installed(entry.kind, entry.name)).toMatchObject({ sourceId: null, version: null });
      }
      expect((await boot.content.load()).loaded).toEqual([]);
      expect(await boot.content.sweep()).toEqual([]);
      expect(boot.settings.getSaved("marketplace")).toMatchObject({
        installedProviderIds: [], installedProviderPresets: [], installedMessagingConnections: [],
      });
      expect(boot.settings.get("marketplace")).toEqual(boot.settings.getSaved("marketplace"));
      expect(await boot.settings.getSecret(secretKey)).toBeNull();
      expect(await boot.settings.hasStoredSecret(secretKey)).toBe(false);
    };

    expect(homeTrust.readAveHomeInputSync(ledgerPath, { requireRegularFile: true }).status).toBe("absent");
    const bootWrites = missingFileAction ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory") : undefined;
    let bootWriteStarted = false;
    const first = await reopenRecovery(options, packageRoot).finally(() => {
      bootWriteStarted = bootWrites?.mock.calls.some(([dir]) => dir === root) ?? false;
      bootWrites?.mockRestore();
    });
    const recordPath = join(packageRoot, "recovery-identities.json");
    const readRecord = () => homeTrust.readAveHomeInputSync(recordPath, { requireRegularFile: true });
    if (keys.length) {
      expect(readRecord()).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys })) });
    }
    const retained = join(root, "retained-evidence");
    if (step === bootOnlyRestart) {
      await observe(first, held);
      // Wait for the automatic write when one was scheduled. The missing-file regression reaches the restart even if none ran.
      if (held && missingFileAction && bootWriteStarted) {
        await expect.poll(() => existsSync(path) && JSON.parse(readFileSync(path, "utf8")).marketplaceContentRecoveryRequired,
          { timeout: 15_000 }).toEqual(expectedMarker);
      }
      if (held) {
        expect(readFileSync(join(packageDir, evidenceFile))).toEqual(file.data);
        await fs.rename(packageDir, retained);
      }
      const restarted = await reopenRecovery(options, packageRoot);
      if (!keys.length && marker === "absent") {
        expect(restarted.view.marketplaceRecoveryPackages).toBeUndefined();
        expect(restarted.content.list("management")).toEqual([]);
      } else {
        await observe(restarted, false);
      }
      expect(restarted.settings.getSaved("features")?.onboardingCompleted).not.toBe(true);
      expect(readFileSync(secrets)).toEqual(secretBytes);
      if (held) expect(readFileSync(join(retained, evidenceFile))).toEqual(file.data);
      if (missingFileAction) {
        expect((await readdir(root)).filter((name) => name.endsWith(".bak"))).toEqual([]);
        expect(existsSync(ledgerPath)).toBe(false);
        const probe = vi.spyOn(ledgerModule, "hasContentPayloadSync");
        try {
          const { kind, name } = provider.plan;
          if (missingFileAction === "remove") {
            await restarted.content.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY);
          } else {
            await expect(restarted.content.install(provider)).rejects.toThrow("switches its source");
            probe.mockClear();
            const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(provider)));
            await restarted.content.install(provider, { switchSource: true, assertConsent: consent });
            expect(consent).toHaveBeenCalled();
          }
          expect(probe.mock.calls.filter(([dir, kinds]) => dir === packageRoot && kinds !== undefined)).toHaveLength(1);
          const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
          expect(ledger.settingsRevisions).toHaveLength(1);
          expect(ledger.settingsRevisions[0].settingsBinding).not.toHaveProperty("predecessor");
          expect(ledger.settingsRevisions[0].settingsBinding.removed).toBe(missingFileAction === "remove" ? true : undefined);
          expect(readFileSync(join(retained, evidenceFile))).toEqual(file.data);
        } finally {
          probe.mockRestore();
        }
      }
      return;
    }
    if (step === "boot") {
      await observe(first, held);
      expect(readFileSync(path)).toEqual(original);
      await observe(await reopenRecovery(options, packageRoot), held);
      return;
    }
    // Capture the notice before the save, then assert each named baseline's individual disk delta first.
    await first.settings.patch({ features: { onboardingCompleted: true } });
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    expect(persisted.marketplaceContentRecoveryRequired).toEqual(expectedMarker);
    if (legacy) {
      await first.settings.patch({});
      expect(JSON.parse(readFileSync(path, "utf8")).marketplaceContentRecoveryRequired).toEqual(expectedMarker);
    }
    await observe(first, held);
    expect(persisted.features.onboardingCompleted).toBe(true);
    if (held) {
      expect(persisted.marketplace).not.toHaveProperty("contentSelections");
      expect(persisted.marketplace).not.toHaveProperty("contentProviderKeyRevisions");
    } else {
      expect(persisted.marketplace.contentSelections ?? {}).toEqual({});
      expect(persisted.marketplace.contentProviderKeyRevisions ?? {}).toEqual({});
    }
    const backups = (await readdir(root)).filter((name) => name.endsWith(".bak"));
    const backupRequired = held && (marker === "absent" || !!selections || legacy) || !held && !!selections;
    expect(backups.map((name) => readFileSync(join(root, name)))).toEqual(backupRequired ? [original] : []);
    expect(readFileSync(secrets)).toEqual(secretBytes);
    if (held) expect(readFileSync(join(packageDir, evidenceFile))).toEqual(file.data);
    if (step === "save") {
      const restarted = await reopenRecovery(options, packageRoot);
      await observe(restarted, held);
      expect(restarted.settings.getSaved("features")?.onboardingCompleted).toBe(true);
      return;
    }

    const target = selections ? selectorPackage : payload === "valid name" ? payloadPackage : markerPackage;
    const { kind, name } = target.plan;
    const targetKey = keyOf(target);
    const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(target)));
    const repair = (content: typeof store) => step === "remove"
      ? content.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY)
      : content.install(target, { switchSource: true, assertConsent: consent });
    const payloadProbe = vi.spyOn(ledgerModule, "hasContentPayloadSync");
    const explicitProbes = () => payloadProbe.mock.calls.filter(([dir, kinds]) => dir === packageRoot && kinds !== undefined);
    try {
      const mutating = step === "remove" || step === "reinstall";
      if (held && mutating) {
        await expect(repair(first.content)).rejects.toThrow("recovery");
        expect(explicitProbes()).toHaveLength(keys.length ? 1 : 0);
        expect(consent).not.toHaveBeenCalled();
        expect(existsSync(ledgerPath)).toBe(false);
        expect(readFileSync(join(packageDir, evidenceFile))).toEqual(file.data);
      }
      if (held || !keys.length && !absentControl) {
        const disk = readFileSync(path);
        const envelope = first.settings.getSavedMarketplaceContentSelection();
        await expect(first.settings.patch({ marketplace: { contentSelections: { [targetKey]: randomUUID() } } })).rejects.toThrow("recovery");
        expect(readFileSync(path)).toEqual(disk);
        expect(first.settings.getSavedMarketplaceContentSelection()).toEqual(envelope);
        expect(existsSync(ledgerPath)).toBe(false);
      }
      if (held) await fs.rename(packageDir, retained);
      if (step === "clear payload + restart" || !keys.length) {
        await observe(await reopenRecovery(options, packageRoot), false);
        return;
      }
      const ready = sameBoot || !held ? first : await reopenRecovery(options, packageRoot);
      if (ready !== first) await observe(ready, false);
      if (step === "reinstall" && !sameBoot) await expect(ready.content.install(target)).rejects.toThrow("switches its source");
      payloadProbe.mockClear();
      const prepare = vi.spyOn(ready.settings, "prepareHeldSettingsRepair");
      try {
        await repair(ready.content);
        if (sameBoot) {
          expect(prepare.mock.calls).toEqual([[targetKey]]);
          const orders = payloadProbe.mock.invocationCallOrder;
          expect(orders[0]).toBeLessThan(prepare.mock.invocationCallOrder[0]);
          expect(orders[1]).toBeGreaterThan(prepare.mock.invocationCallOrder[0]);
        }
      } finally {
        prepare.mockRestore();
      }
      expect(explicitProbes()).toHaveLength(sameBoot ? 2 : 1);
      const repaired = ready === first ? await reopenRecovery(options, packageRoot)
        : await recoveryRuntime(ready.settings, packageRoot);
      const { settingsRevisions } = JSON.parse(readFileSync(ledgerPath, "utf8")) as { settingsRevisions: ledgerModule.LedgerEntry[] };
      expect(settingsRevisions).toHaveLength(1);
      const [revision] = settingsRevisions;
      const freshId = revision.origin.installId;
      expect(freshId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(freshId).not.toBe(fixtureId);
      expect(revision.settingsBinding).not.toHaveProperty("predecessor");
      expect(revision.settingsBinding?.removed).toBe(step === "remove" ? true : undefined);
      expect(repaired.settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: { [targetKey]: freshId } });
      const remaining = keys.filter((key) => key !== targetKey);
      expect(readRecord()).toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: remaining })) });
      expect(repaired.view.marketplaceRecoveryPackages?.toSorted()).toEqual(remaining.length ? remaining : undefined);
      expect((await repaired.content.load()).loaded.map(({ entry }) => entry.name)).toEqual(step === "remove" ? [] : [name]);
      expect(await repaired.settings.getSecret(secretKey)).toBeNull();
      expect(readFileSync(secrets)).toEqual(secretBytes);
      if (held) expect(readFileSync(join(retained, evidenceFile))).toEqual(file.data);
    } finally {
      payloadProbe.mockRestore();
    }
  }

  for (const cell of recoveryCells) {
    describe(`${cell.review} ${cell.id}${cell.excluded ? ` excluded: ${cell.excluded}` : ""}`, () => {
      const { original, step, excluded } = cell;
      it.runIf(process.platform === "win32" && !excluded)(recoveryInvariant,
        () => original ? checkRecoveryMatrix(original, step) : checkRecoverySource(cell), 60_000);
    });
  }
  it.runIf(process.platform === "win32").each([false, null, [], {}, { "provider:marker-router": "invalid" }].map((marker) => ({ marker })))(
    "retains an independently derived recovery key with invalid settings marker %j", async (variant) => {
      const cell = recoveryCells.find((candidate) => candidate.source === "RI" && candidate.selector === "absent"
        && candidate.payload === "valid name" && candidate.record === "absent" && candidate.step === bootOnlyRestart);
      if (!cell) throw new Error("Expected invalid marker restart fixture");
      await checkRecoverySource(cell, variant);
    },
  );
  it.runIf(process.platform === "win32").each(["remove", "reinstall"] as const)(
    "settings file absent, selector absent, valid provider payload, clear payload + boot-only restart: %s",
    (action) => checkRecoveryMatrix(
      { marker: "absent", selector: "absent", payload: "valid name", review: "review13 P1-a" },
      bootOnlyRestart, false, false, action,
    ), 60_000,
  );

  describe.each(recoverySeeds.filter(({ review }) => review !== "matrix").flatMap((seed) =>
    (["remove", "reinstall"] as const).map((step) => ({ ...seed, step }))))(
    "$review same boot step=$step",
    ({ step, ...seed }) => {
      it.runIf(process.platform === "win32")(recoveryInvariant, () => checkRecoveryMatrix(seed, step, true), 60_000);
    },
  );

  it.runIf(process.platform === "win32")("unions legacy declaration keys across repeated ordinary saves", () =>
    checkRecoveryMatrix({ marker: "absent", selector: "absent", payload: "valid name", review: "matrix" }, "clear payload + restart", false, true));

  async function retainProvider(packageRoot: string, name: string) {
    const evidence = join(packageRoot, "provider", name, "1.0.0", "provider.json");
    await fs.mkdir(join(evidence, ".."), { recursive: true });
    await fs.writeFile(evidence, "retained evidence");
  }
  it.runIf(process.platform === "win32").each(["committed", "refused"] as const)(
    "refreshes an open renderer after an ordinary settings save discovers a recovery key (%s)", async (outcome) => {
    // Resolve the server entry directly because the test config aliases the client package.
    const { renderToString } = createRequire(import.meta.url)("react-dom/server") as typeof import("react-dom/server");
    await bootFixture();
    const packages = join(root, "packages");
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const seeded = new SettingsService(options);
    await seeded.patch({});
    const path = settingsFilePath(root);
    const document = JSON.parse(readFileSync(path, "utf8"));
    expect(document.marketplace).not.toHaveProperty("contentSelections");
    await fs.writeFile(path, JSON.stringify({ ...document, marketplaceContentRecoveryRequired: true }));
    await retainProvider(packages, "Invalid Name");
    const settings = new SettingsService({ ...options, sealLegacyMarketplace: true });
    const send = vi.fn((channel: string, payload: unknown) => {
      for (const listener of rendererEvents.get(channel) ?? []) listener({}, payload);
    });
    const deps = { settingsService: settings, mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch),
      getMainWindow: () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }),
      pluginBundleLifecycle: { listRoutineTemplates: () => [] } } as unknown as IpcDeps;
    const token = `t${"a".repeat(32)}`;
    registerMarketplaceContentHandlers(deps, token, () => loadInstalledContent(deps, token, packages));
    const installedContent = buildInstalledContentApiSurface();
    const cached = () => renderToString(createElement(RecoveryPackages));
    try {
      await ensureInstalledContent({ installedContent });
      expect(cached()).toBe("<output>[]</output>");
      send.mockClear();
      await retainProvider(packages, PROVIDER_PRESET.providerId);
      const before = readFileSync(path);
      if (outcome === "refused") {
        const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
        const publication = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
          if (args[0] === path) throw new Error("Settings publication refused");
          return replace(...args);
        });
        try {
          await expect(settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow("Settings publication refused");
          expect(readFileSync(path)).toEqual(before);
          expect(settings.getSaved("features")?.onboardingCompleted).not.toBe(true);
        } finally {
          publication.mockRestore();
        }
      } else {
        await settings.patch({ features: { onboardingCompleted: true } });
      }
      expect(ledgerModule.updateRecoveryIdentities(join(packages, "ledger.json"))?.has("provider:fixture-router")).toBe(true);
      expect((await installedContent.installed())).toMatchObject({ ok: true, content: { marketplaceRecoveryPackages: ["provider:fixture-router"] } });
      await expect.poll(cached).toContain("provider:fixture-router");
      expect(send.mock.calls.map(([channel]) => channel)).not.toContain(CHANNELS.gitMarketplace.catalogChanged);
      expect(send.mock.calls.map(([channel]) => channel)).not.toContain(CHANNELS.prompts.updated);
      const restarted = await reopenRecovery(options, packages);
      expect(restarted.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
    } finally {
      resetInstalledContentForTests();
      ipc.delete(CHANNELS.marketplaceContent.installed);
      rendererEvents.clear();
    }
  });

  it.runIf(process.platform === "win32")("discovers late payload and expands both boolean and keyed markers on the same settings instance", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledger = join(packages, "ledger.json");
    const path = settingsFilePath(root);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const { settings, view } = await reopenRecovery(options, packages, false);
    expect(view.marketplaceRecoveryPackages).toBeUndefined();
    await settings.patch({ features: { onboardingCompleted: false } });
    const original = readFileSync(path);
    const saves = [
      { name: "Invalid Name", marker: true, notice: [] },
      { name: "fixture-router", marker: { "provider:fixture-router": null }, notice: ["provider:fixture-router"] },
      { name: "marker-router", marker: { "provider:fixture-router": null, "provider:marker-router": null }, notice: ["provider:fixture-router", "provider:marker-router"] },
    ];
    let leaseRevision: number | undefined;
    for (const { name, marker, notice } of saves) {
      await retainProvider(packages, name);
      await settings.patch({ features: { onboardingCompleted: true } });
      expect(settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "unavailable", retainedPayload: true });
      expect((await recoveryRuntime(settings, packages)).view.marketplaceRecoveryPackages).toEqual(notice);
      expect(JSON.parse(readFileSync(path, "utf8")).marketplaceContentRecoveryRequired).toEqual(marker);
      expect(existsSync(ledger)).toBe(false);
      leaseRevision ??= settings.getProviderConfigRevision();
      expect(settings.getProviderConfigRevision()).toBe(leaseRevision);
    }
    const backups = (await readdir(root)).filter((name) => name.endsWith(".bak"));
    expect(backups.map((name) => readFileSync(join(root, name)))).toEqual([original]);
    const restarted = await reopenRecovery(options, packages);
    expect(restarted.view.marketplaceRecoveryPackages).toEqual(saves[2].notice);
  });

  it.runIf(process.platform === "win32")("requires host preparation for held repair even if another settings save promotes the key", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    await new SettingsService(options).patch({});
    const name = PROVIDER_PRESET.providerId;
    await retainProvider(packages, name);
    const { settings } = await reopenRecovery(options, packages);
    await settings.patch({});
    expect(settings.getSavedMarketplaceContentSelection().status).toBe("unavailable");
    await fs.rename(join(packages, "provider", name), join(root, "retained-evidence"));
    const withoutPreparation = await ContentStore.open({
      root: packages,
      activation,
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
      hasRetainedInventory: async () => {
        await settings.patch({});
        return false;
      },
    });
    await expect(withoutPreparation.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
    expect(settings.getSavedMarketplaceContentSelection().status).toBe("verified");
    expect(existsSync(join(packages, "ledger.json"))).toBe(false);
  });

  it.runIf(process.platform === "win32")("keeps an established hold when a protected ledger appears during a settings save", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const path = settingsFilePath(root);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    await new SettingsService(options).patch({});
    const name = PROVIDER_PRESET.providerId;
    await retainProvider(packages, name);
    const { settings } = await reopenRecovery(options, packages);
    await settings.patch({});
    await fs.rename(join(packages, "provider", name), join(root, "retained-evidence"));
    const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
    const write = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementationOnce((...args) => {
      expect(args[0]).toBe(path);
      const replaced = replace(...args);
      homeAuthority.writeAveHomeAuthorityFile(join(packages, "ledger.json"), JSON.stringify({ version: 1, packages: [] }));
      return replaced;
    });
    try {
      await settings.patch({ features: { onboardingCompleted: true } });
      expect(settings.getSavedMarketplaceContentSelection()).toEqual({
        status: "unavailable", retainedPayload: true, repair: new Map([[`provider:${name}`, null]]),
      });
      const next = await reopenRecovery(options, packages);
      expect(next.settings.getSavedMarketplaceContentSelection().status).toBe("verified");
      expect(next.view.marketplaceRecoveryPackages).toEqual([`provider:${name}`]);
      expect(next.content.list()).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("persists boot-only identities from valid siblings even when a selector value is malformed", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const path = settingsFilePath(root);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const saved = await new SettingsService(options).patch({ features: { onboardingCompleted: false } });
    const original = Buffer.from(JSON.stringify({ ...saved, marketplace: {
      ...saved.marketplace, contentSelections: { "messaging-connection:fixture-chat": randomUUID(), "provider:discarded": "invalid" },
    } }));
    await fs.writeFile(path, original);
    await retainProvider(packages, PROVIDER_PRESET.providerId);
    const write = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf");
    const keys = ["messaging-connection:fixture-chat", "provider:fixture-router"];
    try {
      const held = await reopenRecovery(options, packages);
      expect(held.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(ledgerModule.updateRecoveryIdentities(join(packages, "ledger.json"))).toEqual(new Set(keys));
      expect(write.mock.calls.some(([destination]) => destination === path)).toBe(false);
      expect(readFileSync(path)).toEqual(original);
      await fs.rename(join(packages, "provider", PROVIDER_PRESET.providerId), join(root, "boot-evidence"));
      write.mockClear();
      const ready = await reopenRecovery(options, packages);
      expect(ready.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(ready.settings.getSavedMarketplaceContentSelection().status).toBe("verified");
      expect(write).not.toHaveBeenCalled();
      expect(readFileSync(path)).toEqual(original);
    } finally {
      write.mockRestore();
    }
  }, 30_000);

  it.runIf(process.platform === "win32")("reopens a canonical keyed replacement with empty selector maps without another backup or write", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const path = settingsFilePath(root);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const saved = await new SettingsService(options).patch({});
    const bytes = Buffer.from(JSON.stringify({
      ...saved,
      marketplace: { ...saved.marketplace, contentSelections: {}, contentProviderKeyRevisions: {} },
      marketplaceContentRecoveryRequired: { "provider:fixture-router": null },
    }));
    await fs.writeFile(path, bytes);
    const hold = vi.spyOn(windowsPathFacts, "holdWindowsDirectory");
    try {
      for (let boot = 0; boot < 2; boot++) {
        const next = await reopenRecovery(options, packages);
        expect(next.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
        expect(next.settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: {} });
        expect(readFileSync(path)).toEqual(bytes);
      }
      expect(hold.mock.calls.filter(([dir]) => dir === root)).toEqual([]);
      expect((await readdir(root)).filter((name) => name.endsWith(".bak"))).toEqual([]);
    } finally {
      hold.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each(["empty", "junction", "UUID install"] as const)(
    "distinguishes retained inventory from recovery identities in an %s package directory",
    async (layout) => {
      await bootFixture();
      const packages = join(root, "packages");
      const options = { userDataPath: root, encryption: unavailableSecretEncryption };
      await new SettingsService(options).patch({});
      const kind = join(packages, "provider");
      const dir = join(kind, PROVIDER_PRESET.providerId);
      await fs.mkdir(kind, { recursive: true });
      if (layout === "empty") await fs.mkdir(dir);
      else if (layout === "UUID install") await fs.mkdir(join(dir, ".installs", randomUUID()), { recursive: true });
      else {
        const target = join(root, "linked-evidence");
        await fs.mkdir(join(target, "1.0.0"), { recursive: true });
        await fs.symlink(target, dir, "junction");
      }
      const keys = layout === "UUID install" ? ["provider:fixture-router"] : [];
      const first = await reopenRecovery(options, packages);
      expect(first.view.marketplaceRecoveryPackages).toEqual(keys);
      expect(first.content.list("management")).toHaveLength(keys.length);
      expect(ledgerModule.hasContentPayloadSync(packages)).toBe(true);
      await first.settings.patch({});
      expect(JSON.parse(readFileSync(settingsFilePath(root), "utf8")).marketplaceContentRecoveryRequired)
        .toEqual(keys.length ? { "provider:fixture-router": null } : true);
      await fs.rename(dir, join(root, "moved-evidence"));
      const next = await reopenRecovery(options, packages);
      expect(next.view.marketplaceRecoveryPackages).toEqual(keys);
      expect(next.settings.getSavedMarketplaceContentSelection().status).toBe(keys.length ? "verified" : "unavailable");
      expect(existsSync(join(packages, "ledger.json"))).toBe(false);
    },
  );

  it.runIf(process.platform === "win32").each([
    ["review13c P1", "corrupt"],
    ["review13c P2", "appeared"],
  ] as const)("%s keeps a directory-only recovery identity through a boot-only restart with %s settings", async (_review, source) => {
    await bootFixture();
    const packages = join(root, "packages");
    const path = settingsFilePath(root);
    const key = "provider:fixture-router";
    let original = Buffer.from("{invalid JSON");
    if (source === "corrupt") await fs.writeFile(path, original);
    await retainProvider(packages, PROVIDER_PRESET.providerId);
    const payload = join(packages, "provider", PROVIDER_PRESET.providerId);
    const release = deferred<void>();
    const holdDirectory = windowsPathFacts.holdWindowsDirectory;
    const bootWrite = source === "appeared" ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory")
      .mockImplementationOnce(async (dir) => {
        await release.promise;
        return holdDirectory(dir);
      }) : undefined;
    const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    try {
      const first = await reopenRecovery(options, packages);
      expect(first.view.marketplaceRecoveryPackages).toEqual([key]);
      if (source === "appeared") {
        expect(bootWrite).toHaveBeenCalledWith(root);
        const settings = first.settings.getAll();
        original = Buffer.from(JSON.stringify({ ...settings,
          features: { ...settings.features, onboardingCompleted: true, pluginWorkerConfinement: false },
        }));
        await fs.writeFile(path, original);
        release.resolve();
        await expect(commit.mock.results[0]?.value).rejects.toThrow("Settings changed during recovery");
      } else {
        expect(commit).not.toHaveBeenCalled();
      }
      expect(readFileSync(path)).toEqual(original);
      await fs.rename(payload, join(root, "retained-evidence"));
      const restarted = await reopenRecovery(options, packages);
      expect(restarted.view.marketplaceRecoveryPackages).toEqual([key]);
      expect(commit).toHaveBeenCalledTimes(source === "appeared" ? 1 : 0);
      expect(readFileSync(path)).toEqual(original);
      expect(homeTrust.readAveHomeInputSync(join(packages, "recovery-identities.json"), { requireRegularFile: true }))
        .toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: [key] })) });
      expect(restarted.content.list("management")).toEqual([
        expect.objectContaining({
          kind: "provider", name: PROVIDER_PRESET.providerId, origin: expect.objectContaining({ sourceId: null }),
        }),
      ]);
      expect(existsSync(join(packages, "ledger.json"))).toBe(false);
    } finally {
      release.resolve();
      commit.mockRestore();
      bootWrite?.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each([
    ["remove", "before settings commit"], ["reinstall", "before settings commit"],
    ["remove", "after settings commit"], ["reinstall", "after settings commit"],
    ["remove", "after rename"], ["reinstall", "after rename"],
  ] as const)("reconciles %s with a failure %s", async (operation, phase) => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = settingsFilePath(root);
    const provider = stagedProvider();
    const target = `provider:${provider.plan.name}`;
    const unrelated = "messaging-connection:unrelated";
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    await fs.writeFile(path, JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
      features: { onboardingCompleted: true, pluginWorkerConfinement: false },
    }));
    const original = readFileSync(path);
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [target, unrelated] })?.size).toBe(2);
    const before = await reopenRecovery(options, packages);
    const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(provider)));
    const mutate = (boot: typeof before) => operation === "remove"
      ? boot.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY)
      : boot.content.install(provider, { switchSource: true, assertConsent: consent });
    const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
    const failure = new Error("Injected commit interruption");
    const publication = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
      if (args[0] === recordPath && phase === "after settings commit") throw failure;
      if (args[0] !== path || phase === "after settings commit") return replace(...args);
      if (phase === "after rename") {
        expect(replace(...args)).toBe(true);
        Object.assign(failure, { committed: true });
      }
      throw failure;
    });
    try {
      if (phase === "before settings commit") {
        await expect(mutate(before)).rejects.toThrow(failure);
        expect(readFileSync(path)).toEqual(original);
        expect(before.content.list()).toEqual([]);
      } else {
        await mutate(before);
      }
      expect(existsSync(ledgerPath)).toBe(true);
      expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual(
        phase === "after rename" ? [unrelated] : [unrelated, target],
      );
    } finally {
      publication.mockRestore();
    }
    const next = await reopenRecovery(options, packages);
    if (phase === "before settings commit") {
      expect(next.content.list()).toEqual([]);
      expect(next.view.marketplaceRecoveryPackages?.toSorted()).toEqual([unrelated, target]);
      await mutate(next);
    } else expect(next.view.marketplaceRecoveryPackages).toEqual([unrelated]);
    expect(next.content.list().map(({ name }) => name)).toEqual(operation === "remove" ? [] : [provider.plan.name]);
    expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(true);
    expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([unrelated]);
  });

  it.runIf(process.platform === "win32")("retains untrusted recovery bytes and refuses repair until protected storage is restored", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const provider = stagedProvider();
    const key = `provider:${provider.plan.name}`;
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] })?.has(key)).toBe(true);
    const original = readFileSync(recordPath);
    const changed = Buffer.from('{"version":1,"keys":[]}');
    await fs.writeFile(recordPath, changed);
    await retainProvider(packages, provider.plan.name);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const first = await reopenRecovery(options, packages);
    expect(first.view.marketplaceRecoveryPackages).toEqual([key]);
    expect(homeTrust.readAveHomeInputSync(recordPath, { requireRegularFile: true }).status).toBe("untrusted");
    const retained = join(root, "retained-evidence");
    await fs.rename(join(packages, "provider", provider.plan.name), retained);
    await expect(first.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
    expect(readFileSync(recordPath)).toEqual(changed);
    await fs.writeFile(recordPath, original);
    const next = await reopenRecovery(options, packages);
    expect(next.view.marketplaceRecoveryPackages).toEqual([key]);
    await next.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY);
    expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([]);
    expect(readFileSync(join(retained, "1.0.0", "provider.json"), "utf8")).toBe("retained evidence");
  });

  it.runIf(process.platform === "win32").each(["root drift", "empty file", "reparse point"] as const)(
    "refuses recovery record publication on %s", async (condition) => {
      await bootFixture();
      const packages = join(root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const target = join(root, "record-evidence");
      await fs.mkdir(packages, { recursive: true });
      if (condition === "root drift") restamp();
      else if (condition === "empty file") await fs.writeFile(recordPath, "");
      else {
        await fs.mkdir(target);
        await fs.writeFile(join(target, "evidence"), "unchanged");
        await fs.symlink(target, recordPath, "junction");
      }
      expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: ["provider:fixture-router"] })).toBeUndefined();
      if (condition === "root drift") expect(existsSync(recordPath)).toBe(false);
      else if (condition === "empty file") expect(readFileSync(recordPath, "utf8")).toBe("");
      else expect(readFileSync(join(target, "evidence"), "utf8")).toBe("unchanged");
    },
  );

  it.runIf(process.platform === "win32").each([
    ["unreadable", null], ["array", "[]"], ["null", "null"], ["scalar", "42"],
    ["normalization read failure", '{"features":{"pluginWorkerConfinement":false}}'],
    ["invalid provider setting", '{"llm":{"provider":"openai-compatible","vendors":{"openai-compatible":{"wire":"invalid"}}}}'],
  ] as const)("records directory identities before the settings loader returns or throws for %s", async (variant, bytes) => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const path = settingsFilePath(root);
    const provider = stagedProvider();
    const key = `provider:${provider.plan.name}`;
    if (bytes === null) {
      await fs.mkdir(path);
      await fs.writeFile(join(path, "evidence"), "unreadable settings path");
    } else await fs.writeFile(path, bytes);
    await retainProvider(packages, provider.plan.name);
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    const normalization = variant === "normalization read failure"
      ? vi.spyOn(settingsNormalization, "mergeLlmPatch").mockImplementationOnce(() => { throw new Error("Settings normalization failed"); })
      : undefined;
    try {
      if (variant === "invalid provider setting") {
        expect(() => new SettingsService({ ...options, sealLegacyMarketplace: true })).toThrow(LlmProviderSettingsError);
      } else {
        const first = await reopenRecovery(options, packages);
        expect(first.view.marketplaceRecoveryPackages).toEqual([key]);
        expect(first.settings.getSavedMarketplaceContentSelection().status).toBe("unavailable");
        if (normalization) expect(normalization).toHaveBeenCalled();
      }
    } finally {
      normalization?.mockRestore();
    }
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath)?.has(key)).toBe(true);
    await fs.rename(join(packages, "provider", provider.plan.name), join(root, "retained-evidence"));
    const restore = bytes === null || variant === "invalid provider setting" || variant === "normalization read failure";
    if (restore) await fs.rename(path, `${path}.retained`);
    const next = await reopenRecovery(options, packages);
    expect(next.view.marketplaceRecoveryPackages).toEqual([key]);
    expect(existsSync(ledgerPath)).toBe(false);
    if (bytes === null) expect(readFileSync(join(`${path}.retained`, "evidence"), "utf8")).toBe("unreadable settings path");
    else expect(readFileSync(restore ? `${path}.retained` : path, "utf8")).toBe(bytes);
  });

  it.runIf(process.platform === "win32").each(["remove", "reinstall"] as const)(
    "review13d U refuses %s after a late loader failure",
    async (operation) => {
      await bootFixture();
      const packages = join(root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const path = settingsFilePath(root);
      const provider = stagedProvider();
      const key = `provider:${provider.plan.name}`;
      const raw = Buffer.from('{"features":{"onboardingCompleted":true,"pluginWorkerConfinement":false}}');
      await fs.writeFile(path, raw);
      ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] });
      const record = readFileSync(recordPath);
      const normalization = vi.spyOn(settingsNormalization, "normalizeAppearance").mockImplementationOnce(() => {
        throw new Error("Late settings normalization failed");
      });
      const boot = await reopenRecovery({ userDataPath: root, encryption: unavailableSecretEncryption }, packages)
        .finally(() => normalization.mockRestore());
      expect(boot.view.marketplaceRecoveryPackages).toEqual([key]);
      expect(boot.settings.getSavedMarketplaceContentSelection().status).toBe("unavailable");
      const mutation = operation === "remove"
        ? boot.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY)
        : boot.content.install(provider, { switchSource: true, assertConsent: vi.fn() });
      const outcome = await mutation.then(() => null, (error: unknown) => error);
      expect.soft(outcome).toBeInstanceOf(Error);
      expect.soft(readFileSync(path)).toEqual(raw);
      expect.soft(readFileSync(recordPath)).toEqual(record);
      expect(existsSync(ledgerPath)).toBe(false);
    },
  );

  it.runIf(process.platform === "win32").each(["late loader failure", "invalid marker"] as const)(
    "review13d retains a pending clear with a trusted exact removal under %s",
    async (fault) => {
      await bootFixture();
      const packages = join(root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const path = settingsFilePath(root);
      const provider = stagedProvider();
      const key = `provider:${provider.plan.name}`;
      const options = { userDataPath: root, encryption: unavailableSecretEncryption };
      await fs.writeFile(path, '{"features":{"onboardingCompleted":true,"pluginWorkerConfinement":false}}');
      ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] });
      const before = await reopenRecovery(options, packages);
      await before.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY);
      ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] });
      if (fault === "invalid marker") {
        await fs.writeFile(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), marketplaceContentRecoveryRequired: false }));
      }
      const record = readFileSync(recordPath);
      const raw = readFileSync(path);
      const normalization = fault === "late loader failure"
        ? vi.spyOn(settingsNormalization, "normalizeAppearance").mockImplementationOnce(() => {
          throw new Error("Late settings normalization failed");
        }) : undefined;
      const boot = await reopenRecovery(options, packages).finally(() => normalization?.mockRestore());
      expect(boot.settings.getSavedMarketplaceContentSelection().status).toBe("unavailable");
      expect.soft(boot.view.marketplaceRecoveryPackages).toEqual([key]);
      expect.soft(readFileSync(recordPath)).toEqual(record);
      expect(readFileSync(path)).toEqual(raw);
    },
  );

  it.runIf(process.platform === "win32")("U-late preserves a settings winner and defers an exact pending clear", async () => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = settingsFilePath(root);
    const provider = stagedProvider();
    const name = provider.plan.name;
    const key = `provider:${name}`;
    const disjoint = "messaging-connection:unrelated";
    const keys = [disjoint, key];
    const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
    await fs.writeFile(path, JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
      features: { onboardingCompleted: false, pluginWorkerConfinement: false },
    }));
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] })).toEqual(new Set([key]));
    const before = await reopenRecovery(options, packages);
    await before.content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY);
    const original = readFileSync(path);
    const saved = JSON.parse(original.toString());
    const removalId = saved.marketplace.contentSelections[key];
    const ledger = readFileSync(ledgerPath);
    expect(typeof removalId).toBe("string");
    expect(JSON.parse(ledger.toString()).settingsRevisions).toContainEqual(expect.objectContaining({
      kind: "provider", name, origin: expect.objectContaining({ installId: removalId }),
      settingsBinding: expect.objectContaining({ removed: true }),
    }));
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: keys })).toEqual(new Set(keys));
    const record = readFileSync(recordPath);
    const winner = JSON.stringify({ ...saved, features: { ...saved.features, onboardingCompleted: true } }, null, 2);
    const winnerBytes = Buffer.from(winner);
    expect(winnerBytes).not.toEqual(original);

    await retainProvider(packages, name);
    const payloadRoot = join(packages, "provider", name);
    const payloadPath = join(payloadRoot, "1.0.0", "provider.json");
    const payload = readFileSync(payloadPath);
    await before.settings.setSecret(marketplaceProviderPresetSecretKey(name), "retained credential");
    const credentialsPath = join(root, "config", "ave-secrets.json");
    const credentials = readFileSync(credentialsPath);
    const readProtected = homeTrust.readAveHomeInputSync;
    const assertWinner = () => {
      expect(readFileSync(path)).toEqual(winnerBytes);
      expect(readProtected(path, { requireRegularFile: true })).toMatchObject({ status: "trusted", bytes: winnerBytes });
    };

    const trace: string[] = [];
    const internals = SettingsService.prototype as unknown as {
      commit(): Promise<void>;
      settingsRecoverySourceMatches(bytes: Buffer): boolean;
    };
    let comparing = false;
    const readback = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementation((file, ...args) => {
      const result = readProtected(file, ...args);
      if (file === path && comparing) {
        expect(args[0]).toMatchObject({ requireRegularFile: true });
        if (result.status === "trusted" && result.bytes.equals(original)) trace.push("protected readback: original");
        else if (result.status === "trusted" && result.bytes.equals(winnerBytes)) trace.push("protected readback: winner");
        else trace.push("unexpected readback");
      }
      return result;
    });
    const matchesSource = internals.settingsRecoverySourceMatches;
    const comparison = vi.spyOn(internals, "settingsRecoverySourceMatches").mockImplementation(function (this: typeof internals, bytes) {
      comparing = true;
      try {
        const matches = matchesSource.call(this, bytes);
        trace.push(`source comparison: ${matches}`);
        return matches;
      } finally {
        comparing = false;
      }
    });
    const normalize = settingsNormalization.normalizeAppearance;
    const normalization = vi.spyOn(settingsNormalization, "normalizeAppearance").mockImplementationOnce((...args) => {
      homeAuthority.writeAveHomeAuthorityFile(path, winner);
      trace.push("winner published");
      const result = normalize(...args);
      trace.push("appearance normalization completed");
      return result;
    });
    const commit = vi.spyOn(internals, "commit");
    const update = vi.spyOn(ledgerModule, "updateRecoveryIdentities");
    const stageRevision = vi.spyOn(ContentLedger.prototype, "stageSettingsRevision");
    const mkdir = vi.spyOn(fsPromises, "mkdir");
    try {
      const boot = await reopenRecovery(options, packages).finally(() => {
        readback.mockRestore();
        comparison.mockRestore();
        normalization.mockRestore();
      });
      const { settingsSource, settingsRecovery } = boot.settings as unknown as {
        settingsSource?: unknown;
        settingsRecovery?: unknown;
      };
      expect(settingsSource).toBeUndefined();
      expect(settingsRecovery).toBeUndefined();
      expect(trace).toEqual([
        "protected readback: original", "source comparison: true", "winner published",
        "appearance normalization completed", "protected readback: winner", "source comparison: false",
      ]);
      expect(commit).not.toHaveBeenCalled();
      expect(boot.settings.getSavedMarketplaceContentSelection()).toMatchObject({
        status: "unavailable", repair: new Map(keys.map((name) => [name, null])),
      });
      expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(boot.content.list()).toEqual([]);
      assertWinner();
      expect(readProtected(recordPath, { requireRegularFile: true })).toMatchObject({ status: "trusted", bytes: record });
      expect(ledgerModule.updateRecoveryIdentities(ledgerPath)).toEqual(new Set(keys));

      const payloadTree = (await readdir(payloadRoot, { recursive: true })).sort();
      const review = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(provider)));
      mkdir.mockClear();
      stageRevision.mockClear();
      await expect(boot.content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
      await expect(boot.content.install(provider, { switchSource: true, assertConsent: review })).rejects.toThrow("recovery");
      expect(stageRevision).not.toHaveBeenCalled();
      expect(mkdir.mock.calls.some(([dir]) => String(dir).startsWith(payloadRoot))).toBe(false);
      expect(update.mock.calls.some(([, change]) => change !== undefined && "clear" in change)).toBe(false);
      expect(readFileSync(ledgerPath)).toEqual(ledger);
      expect((await readdir(payloadRoot, { recursive: true })).sort()).toEqual(payloadTree);
      expect(readFileSync(payloadPath)).toEqual(payload);
      expect(readFileSync(credentialsPath)).toEqual(credentials);
      expect(readProtected(recordPath, { requireRegularFile: true })).toMatchObject({ status: "trusted", bytes: record });
      assertWinner();
    } finally {
      mkdir.mockRestore();
      stageRevision.mockRestore();
      update.mockRestore();
      commit.mockRestore();
    }

    const next = await reopenRecovery(options, packages);
    expect(next.settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: { [key]: removalId } });
    expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(true);
    expect(next.content.list()).toEqual([]);
    expect(next.view.marketplaceRecoveryPackages).toEqual([disjoint]);
    expect(readProtected(recordPath, { requireRegularFile: true })).toMatchObject({
      status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: [disjoint] })),
    });
    assertWinner();
  });

  it.runIf(process.platform === "win32").each(
    (["marker", "credential references"] as const).flatMap((field) =>
      (["absent", "present", "unreadable"] as const).map((record) => [field, record] as const)),
  )("review13d RI keeps a valid %s sibling with a %s record", async (field, record) => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = settingsFilePath(root);
    const id = randomUUID();
    const key = "provider:retained-router";
    const unrelated = "messaging-connection:unrelated";
    if (record === "present") ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [unrelated] });
    if (record === "unreadable") homeAuthority.writeAveHomeAuthorityFile(recordPath, "{invalid");
    const raw = JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
      features: { onboardingCompleted: true, pluginWorkerConfinement: false },
      ...(field === "marker"
        ? { marketplaceContentRecoveryRequired: { [key]: id, "provider:broken-router": "invalid" } }
        : { marketplace: { contentProviderKeyRevisions: { "retained-router": id, "broken-router": "invalid" } } }),
    });
    await fs.writeFile(path, raw);
    const boot = await reopenRecovery({ userDataPath: root, encryption: unavailableSecretEncryption }, packages);
    const keys = record === "present" ? [unrelated, key] : [key];
    expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
    const selection = boot.settings.getSavedMarketplaceContentSelection();
    expect(selection.status !== "missing" && selection.repair?.get(key)).toBe(null);
    expect(boot.settings.getSaved("marketplace")?.contentSelections?.[key]).toBeUndefined();
    expect(boot.settings.getSaved("marketplace")?.contentProviderKeyRevisions?.["retained-router"]).toBeUndefined();
    expect(boot.content.list()).toEqual([]);
    expect(boot.content.list("management")).toContainEqual(expect.objectContaining({
      kind: "provider", name: "retained-router", origin: expect.objectContaining({ sourceId: null }),
    }));
    if (record === "unreadable") expect(readFileSync(recordPath, "utf8")).toBe("{invalid");
    else expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual(keys);
    expect(readFileSync(path, "utf8")).toBe(raw);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it.runIf(process.platform === "win32").each([
    ["R0", "replacement", "absent"], ["RT", "directory guard", "absent"], ["RK", "backup", "absent"],
    ["RI", "replacement", "absent"], ["M", "replacement", "absent"], ["U", "backup", "absent"],
    ...(["R0", "RT", "RK", "RI", "M", "U"] as const).flatMap((source) =>
      (["absent", "present", "unreadable"] as const).map((record) => [source, "staging", record] as const)),
  ] as const)("keeps recovery evidence across a %s settings write failure at %s with a %s record", async (source, phase, record) => {
    await bootFixture();
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = settingsFilePath(root);
    const provider = stagedProvider();
    const key = `provider:${provider.plan.name}`;
    const raw = source === "M" ? undefined : source === "U" ? "{bad JSON" : JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
      features: { onboardingCompleted: false, pluginWorkerConfinement: false },
      marketplace: source === "RK" ? { contentSelections: { [key]: null } } : undefined,
      marketplaceContentRecoveryRequired: source === "RT" ? true : source === "RK" ? [key] : source === "RI" ? false : undefined,
    });
    if (raw !== undefined) await fs.writeFile(path, raw);
    await retainProvider(packages, provider.plan.name);
    const unrelated = "messaging-connection:unrelated";
    if (record === "present") ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [unrelated] });
    if (record === "unreadable") homeAuthority.writeAveHomeAuthorityFile(recordPath, "{invalid");
    const keys = record === "present" ? [unrelated, key] : [key];
    const failure = new Error("Injected settings write failure");
    const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
    const hold = windowsPathFacts.holdWindowsDirectory;
    const backup = featureNamespace.writeAuthorityFileAtomicAtPath;
    const guarded = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
      if (args[0] === path && phase.endsWith("replacement")) throw failure;
      return replace(...args);
    });
    const directory = vi.spyOn(windowsPathFacts, "holdWindowsDirectory").mockImplementation((dir) => {
      if (dir === root && phase === "directory guard") return Promise.reject(failure);
      return hold(dir);
    });
    const backupWriter = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementation((...args) => {
      if (args[0].startsWith(`${path}.corrupt-`) && phase === "backup") return Promise.reject(failure);
      return backup(...args);
    });
    let stagePath: string | undefined;
    let stageFd: number | undefined;
    const { openSync: open, fsyncSync: sync } = await vi.importActual<typeof filesystem>("node:fs");
    const openStage = vi.spyOn(filesystem, "openSync").mockImplementation((...args) => {
      const fd = open(...args);
      if (phase === "staging" && typeof args[0] === "string" && args[0].startsWith(join(root, `.${basename(path)}.`))
        && args[1] === "wx") {
        stagePath = args[0];
        stageFd = fd;
      }
      return fd;
    });
    const syncStage = vi.spyOn(filesystem, "fsyncSync").mockImplementation((fd) => {
      if (fd === stageFd) {
        stageFd = undefined;
        throw failure;
      }
      sync(fd);
    });
    const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
    const options = { userDataPath: root, encryption: unavailableSecretEncryption };
    try {
      const first = await reopenRecovery(options, packages);
      expect(first.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      if (source === "M") await expect(commit.mock.results[0]?.value).rejects.toThrow(failure);
      else await expect(first.settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow(failure);
      if (phase === "staging") {
        expect(stagePath).toBeDefined();
        expect(stagePath && existsSync(stagePath)).toBe(false);
      }
      if (record === "unreadable") expect(readFileSync(recordPath, "utf8")).toBe("{invalid");
      else expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual(keys);
      if (raw === undefined) expect(existsSync(path)).toBe(false);
      else expect(readFileSync(path, "utf8")).toBe(raw);
    } finally {
      commit.mockRestore();
      backupWriter.mockRestore();
      directory.mockRestore();
      guarded.mockRestore();
      syncStage.mockRestore();
      openStage.mockRestore();
    }
    await fs.rename(join(packages, "provider", provider.plan.name), join(root, "retained-evidence"));
    const next = await reopenRecovery(options, packages);
    expect(next.view.marketplaceRecoveryPackages?.toSorted() ?? []).toEqual(record === "unreadable" && source !== "RK" ? [] : keys);
    expect(next.settings.getSaved("features")?.onboardingCompleted).not.toBe(true);
  });

  it.runIf(process.platform === "win32").each(["W/R0 ordinary save", "W/M startup"] as const)(
    "%s preserves durable recovery identities after guarded rename failure",
    async (cell) => {
      await bootFixture();
      const packages = join(root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const path = settingsFilePath(root);
      const name = stagedProvider().plan.name;
      const key = `provider:${name}`;
      const disjoint = "messaging-connection:unrelated";
      const ordinary = cell === "W/R0 ordinary save";
      const keys = ordinary ? [disjoint, key] : [key];
      const raw = ordinary ? Buffer.from(JSON.stringify({
        appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared"],
        features: { onboardingCompleted: false, pluginWorkerConfinement: false },
      })) : undefined;
      const readProtected = (file: string) => homeTrust.readAveHomeInputSync(file, { requireRegularFile: true });
      const record = Buffer.from(JSON.stringify({ version: 1, keys }));
      const options = { userDataPath: root, encryption: unavailableSecretEncryption };
      if (raw) {
        await fs.writeFile(path, raw);
        expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [disjoint] })).toEqual(new Set([disjoint]));
      } else {
        expect(readProtected(path).status).toBe("absent");
        expect(readProtected(recordPath).status).toBe("absent");
      }
      await retainProvider(packages, name);
      expect(existsSync(ledgerPath)).toBe(false);

      const trace: string[] = [];
      const failure = Object.assign(new Error("Settings rename failed"), { code: "EIO" });
      let stage: { path: string; fd: number } | undefined;
      let checkingSource = false;
      const { openSync: open, fsyncSync: sync, renameSync: rename, lstatSync: lstat } = await vi.importActual<typeof filesystem>("node:fs");
      const openStage = vi.spyOn(filesystem, "openSync").mockImplementation((file, flags, mode) => {
        const fd = open(file, flags, mode);
        if (typeof file === "string" && file.startsWith(join(root, `.${basename(path)}.`)) && flags === "wx") {
          stage = { path: file, fd };
        }
        return fd;
      });
      const syncStage = vi.spyOn(filesystem, "fsyncSync").mockImplementation((fd) => {
        sync(fd);
        if (fd === stage?.fd) trace.push("settings stage fsync succeeded");
      });
      const readInput = homeTrust.readAveHomeInputSync;
      const readSource = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementation((file, options) => {
        const input = readInput(file, options);
        if (ordinary && checkingSource && file === path && options?.requireRegularFile
          && input.status === "trusted" && raw?.equals(input.bytes)) {
          trace.push("settings source bytes read");
        }
        return input;
      });
      const probeSource = vi.spyOn(filesystem, "lstatSync").mockImplementation((file, options) => {
        const entry = lstat(file, options);
        if (!ordinary && checkingSource && file === path && options?.throwIfNoEntry === false && entry === undefined) {
          trace.push("settings source absence probed");
        }
        return entry;
      });
      const replace = homeAuthority.replaceAveHomeAuthorityFileIf;
      const guarded = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation(
        (destination, body, precondition, ...rest) => {
          if (destination !== path) return replace(destination, body, precondition, ...rest);
          return replace(destination, body, () => {
            checkingSource = true;
            try {
              const matches = precondition();
              trace.push(`settings source precondition: ${matches}`);
              return matches;
            } finally {
              checkingSource = false;
            }
          }, ...rest);
        },
      );
      const renameStage = vi.spyOn(filesystem, "renameSync").mockImplementation((from, to) => {
        if (from === stage?.path && to === path) {
          trace.push("settings rename injected EIO");
          throw failure;
        }
        rename(from, to);
      });
      const commit = vi.spyOn(SettingsService.prototype as unknown as { commit(): Promise<void> }, "commit");
      const assertRecord = () => {
        expect(readProtected(recordPath)).toMatchObject({ status: "trusted", bytes: record });
        expect(ledgerModule.updateRecoveryIdentities(ledgerPath)).toEqual(new Set(keys));
      };
      try {
        const settings = new SettingsService({ ...options, sealLegacyMarketplace: true });
        assertRecord();
        expect(trace).toEqual([]);
        const boot = await recoveryRuntime(settings, packages);
        if (ordinary) {
          expect(commit).not.toHaveBeenCalled();
          expect(readFileSync(path)).toEqual(raw);
          expect(readProtected(path)).toMatchObject({ status: "trusted", bytes: raw });
          assertRecord();
          await expect(settings.patch({ features: { onboardingCompleted: true } })).rejects.toThrow(failure);
        } else {
          expect(commit).toHaveBeenCalledTimes(1);
          await expect(commit.mock.results[0]?.value).rejects.toThrow(failure);
        }
        expect(trace).toEqual([
          "settings stage fsync succeeded",
          ordinary ? "settings source bytes read" : "settings source absence probed",
          "settings source precondition: true",
          "settings rename injected EIO",
        ]);
        expect(stage).toBeDefined();
        if (stage) expect(existsSync(stage.path)).toBe(false);
        if (ordinary) {
          expect(readFileSync(path)).toEqual(raw);
          expect(readProtected(path)).toMatchObject({ status: "trusted", bytes: raw });
        } else {
          expect(existsSync(path)).toBe(false);
          expect(readProtected(path).status).toBe("absent");
        }
        assertRecord();
        expect(boot.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
        expect(boot.content.list()).toEqual([]);
        expect(existsSync(ledgerPath)).toBe(false);
      } finally {
        commit.mockRestore();
        renameStage.mockRestore();
        guarded.mockRestore();
        probeSource.mockRestore();
        readSource.mockRestore();
        syncStage.mockRestore();
        openStage.mockRestore();
      }
      await fs.rename(join(packages, "provider", name), join(root, "retained-evidence"));
      const next = await reopenRecovery(options, packages);
      assertRecord();
      expect(next.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(next.content.list()).toEqual([]);
      expect(next.content.list("management")).toContainEqual(
        expect.objectContaining({ kind: "provider", name, origin: expect.objectContaining({ sourceId: null }) }),
      );
      if (ordinary) {
        expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(false);
        expect(readFileSync(path)).toEqual(raw);
      } else {
        expect(existsSync(path)).toBe(false);
        expect(readProtected(path).status).toBe("absent");
      }
      expect(existsSync(ledgerPath)).toBe(false);
    },
  );

  it.runIf(process.platform === "win32").each(["missing", "corrupt", "appeared after load"] as const)(
    "guards ordinary held settings recovery when the settings file is %s",
    async (source) => {
      await bootFixture();
      const packages = join(root, "packages");
      const path = settingsFilePath(root);
      const original = Buffer.from("corrupt settings evidence");
      const options = { userDataPath: root, encryption: unavailableSecretEncryption };
      if (source === "corrupt") await fs.writeFile(path, original);
      await retainProvider(packages, PROVIDER_PRESET.providerId);
      const appeared = deferred<void>();
      const holdDirectory = windowsPathFacts.holdWindowsDirectory;
      const bootWrite = source === "appeared after load" ? vi.spyOn(windowsPathFacts, "holdWindowsDirectory")
        .mockImplementationOnce(async (dir) => {
          await appeared.promise;
          return holdDirectory(dir);
        }) : undefined;
      const boot = await reopenRecovery(options, packages).catch((error: unknown) => {
        appeared.resolve();
        bootWrite?.mockRestore();
        throw error;
      });
      if (source === "appeared after load") {
        try {
          expect(boot.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
          expect(bootWrite).toHaveBeenCalledWith(root);
          await fs.writeFile(path, original);
        } finally {
          appeared.resolve();
          bootWrite?.mockRestore();
        }
        await expect(boot.settings.patch({})).rejects.toThrow("Settings changed during recovery");
        expect(readFileSync(path)).toEqual(original);
      } else {
        expect(boot.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
        await boot.settings.patch({ features: { onboardingCompleted: true } });
        const persisted = JSON.parse(readFileSync(path, "utf8"));
        expect(persisted.marketplaceContentRecoveryRequired).toEqual({ "provider:fixture-router": null });
        expect(persisted.features.onboardingCompleted).toBe(true);
      }
      const backups = (await readdir(root)).filter((name) => name.endsWith(".bak"));
      expect(backups.map((name) => readFileSync(join(root, name)))).toEqual(source === "corrupt" ? [original] : []);
      const restarted = await reopenRecovery(options, packages);
      expect(restarted.view.marketplaceRecoveryPackages).toEqual(["provider:fixture-router"]);
    },
  );

  it.runIf(process.platform === "win32").each([
    ["remove", "payload and indexed grant"], ["reinstall", "payload and indexed grant"],
    ["remove", "payload"], ["reinstall", "indexed grant"], ["remove", "snapshot"],
  ] as const)(
    "refuses first settings repair via %s with retained %s across two boots",
    async (action, evidence) => {
      await bootFixture();
      const packageRoot = join(root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const hasPayload = evidence.includes("payload");
      const hasGrant = evidence.includes("grant");
      let retained: { path: string; bytes: Buffer } | undefined;
      if (hasPayload) {
        const url = "https://notes.example.test/mcp";
        const plugin = stageLocalAgentPlugin([
          { path: "plugin.json", data: Buffer.from(JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            name: "team-kit", version: "1.0.0", description: "Team tools",
          })) },
          { path: "mcp.json", data: Buffer.from(JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
            mcpServers: { notes: { type: "streamable-http", url } },
          })) },
        ]);
        const { entry } = await store.install(plugin);
        const path = join(store.packageDir(entry), "mcp.json");
        retained = { path, bytes: readFileSync(path) };
        await fs.unlink(ledgerPath);
      }
      if (evidence === "snapshot") {
        const source = join(root, "marketplaces", "Fixture");
        const dir = join(source, "snapshots");
        const path = join(dir, `${"a".repeat(40)}.json`);
        const pin = "b".repeat(40);
        await fs.mkdir(dir, { recursive: true });
        await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ pinnedCommit: pin, enabled: true }));
        const bytes = Buffer.from("retained snapshot");
        await fs.writeFile(path, bytes);
        retained = { path, bytes };
      }
      const name = PROVIDER_PRESET.providerId;
      const selectionKey = `provider:${name}`;
      await fs.writeFile(settingsFilePath(root), JSON.stringify({ marketplace: { contentSelections: { [selectionKey]: null } } }));

      const id = bundledConfigId({ kind: "agent-plugin", name: "team-kit" }, "notes");
      const grantKey = "mcp.oauth.fixture-grant";
      const indexKey = "mcp.oauth.index";
      const index = JSON.stringify({ [id]: grantKey });
      const secrets = new Map(hasGrant ? [[grantKey, "fixture grant"], [indexKey, index]] : []);
      const deleteSecret = vi.fn(async (key: string) => { secrets.delete(key); });
      const offline = async () => { throw new Error("Unexpected OAuth request"); };
      const boot = async () => {
        const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, sealLegacyMarketplace: true });
        const manager = new McpManager(new McpGovernance(), new ToolRegistry(), offline, join(root, "mcp", "servers.json"),
          undefined, undefined, settings, {
            redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: offline,
            secrets: {
              canStoreEncrypted: async () => true,
              getSecret: async (key) => secrets.get(key) ?? null,
              setSecret: async (key, value) => { secrets.set(key, value); },
              deleteSecret,
            },
          });
        const { store: content } = await loadInstalledContent({ settingsService: settings, mcpManager: manager,
          getMainWindow: () => null } as IpcDeps, "token", packageRoot);
        await manager.reconcileBundledCredentials("agent-plugin");
        return { settings, content };
      };

      for (let turn = 0; turn < 2; turn++) {
        const { settings, content } = await boot();
        if (hasGrant) {
          expect.soft(secrets.get(grantKey)).toBe("fixture grant");
          expect.soft(secrets.get(indexKey)).toBe(index);
        }
        if (retained) expect.soft(readFileSync(retained.path)).toEqual(retained.bytes);
        expect.soft(existsSync(ledgerPath)).toBe(false);
        expect.soft(content.hasVerifiedInventory()).toBe(false);
        expect.soft(content.list()).toEqual([]);
        expect.soft(settings.get("marketplace").installedProviderPresets).toEqual([]);
        const selection = settings.getSavedMarketplaceContentSelection();
        expect.soft(selection.status === "verified" && [...selection.repair?.keys() ?? []]).toEqual([selectionKey]);
        if (turn === 1) {
          expect.soft(settings.get("features")?.onboardingCompleted).toBe(true);
          continue;
        }
        await settings.patch({ features: { onboardingCompleted: true } });
        const repair = action === "remove" ? content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY)
          : content.install(stagedProvider(), { switchSource: true });
        await expect.soft(repair).rejects.toThrow("recovery");
      }
      expect.soft(deleteSecret).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.platform === "win32").each(["darwin", "linux"] as const)(
    "keeps a source-free Windows tombstone outside %s ledger acceptance across two boots",
    async (platform) => {
      await bootFixture();
      const ledgerPath = join(root, "packages", "ledger.json");
      const { entry } = await store.install(stagedProvider());
      const ledger = await ContentLedger.open(ledgerPath);
      const installId = randomUUID();
      await ledger.stageSettingsRevision({
        ...entry,
        settingsBinding: { removed: true },
        origin: { ...entry.origin, sourceId: null, sourceOrigin: null, commit: null, installId,
          payloadDir: ledgerModule.installPayloadDir(entry.kind, entry.name, installId) },
      }, () => {});

      for (let boot = 0; boot < 2; boot++) {
        expect((await ContentLedger.open(ledgerPath)).list()).toEqual([entry]);
        const input = await homeTrust.readAveHomeInput(ledgerPath);
        expect(input.status).toBe("trusted");
        // Exercise only the platform-dependent parser on this Windows host.
        const inputSpy = vi.spyOn(homeTrust, "readAveHomeInput").mockResolvedValue(input);
        const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        try {
          await expect(ContentLedger.open(ledgerPath)).rejects.toThrow("unknown field");
        } finally {
          platformSpy.mockRestore();
          inputSpy.mockRestore();
        }
      }
    },
  );

  it("gates the source-free Windows tombstone parser exception on Windows", () => {
    const ledger = readFileSync(new URL("../ledger.ts", import.meta.url), "utf8");
    expect(ledger).toMatch(/const sourceFreeRemoval = process\.platform === "win32" && settingsRevision/);
  });

  it.runIf(process.platform === "win32").each([
    ["null selector", "remove"], ["changed declaration", "remove"], ["orphan receipt", "remove"],
    ["null selector", "reinstall"], ["changed declaration", "reinstall"], ["orphan receipt", "reinstall"],
    ["noncanonical declaration", "remove"], ["receipt without revision", "remove"], ["unselected source switch", "remove"],
    ["legacy recovery key", "remove"], ["duplicate declaration", "remove"], ["duplicate declaration", "reinstall"],
    ["unparseable duplicate declaration", "fence"],
  ] as const)(
    "saves settings across two boots and repairs a package with %s via %s",
    async (scenario, action) => {
      await bootFixture();
      const packageRoot = join(root, "packages");
      const path = settingsFilePath(root);
      const ledgerPath = join(packageRoot, "ledger.json");
      const makeSettings = (sealLegacyMarketplace = true) => new SettingsService({
        userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace,
      });
      const open = (settingsService: SettingsService) => ContentStore.open({
        root: packageRoot, activation: createContentActivation({ settingsService, getMainWindow: () => null } as IpcDeps),
        settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
      });
      const legacy = { ...PROVIDER_PRESET, providerId: "Legacy.Router_2" };
      const legacyKey = marketplaceProviderPresetSecretKey(legacy.providerId);
      const legacySelection = `provider:${legacy.providerId}`;
      if (scenario === "legacy recovery key") {
        const initial = makeSettings(false);
        await initial.installMarketplaceProviderPreset(legacy);
        await initial.setSecret(legacyKey, "legacy-fixture-key");
      }
      const settings = makeSettings();
      if (scenario === "legacy recovery key") {
        expect(await settings.getSecret(legacyKey)).toBe("legacy-fixture-key");
      }
      const active = await open(settings);
      const { entry } = await active.install(stagedProvider());
      const other = { ...PROVIDER_PRESET, providerId: "other-router" };
      await active.install(stagedProvider(other));
      const key = marketplaceProviderPresetSecretKey(entry.name);
      const otherKey = marketplaceProviderPresetSecretKey(other.providerId);
      await settings.setSecret(key, "original-fixture-key");
      await settings.setSecret(otherKey, "unaffected-fixture-key");
      const changed = JSON.parse(readFileSync(path, "utf8")) as AppSettings;
      const selectors = changed.marketplace.contentSelections;
      if (!selectors) throw new Error("Expected installed settings selections");
      const selectionKey = `provider:${entry.name}`;
      if (scenario === "null selector" || scenario === "legacy recovery key") {
        selectors[selectionKey] = null;
        if (scenario === "legacy recovery key") {
          const declaration = changed.marketplace.installedProviderPresets.find(({ providerId }) => providerId === legacy.providerId);
          if (!declaration) throw new Error("Expected the sealed legacy fixture");
          declaration.baseUrl = "https://changed.example.test/v1";
        }
      } else if (scenario === "changed declaration" || scenario === "noncanonical declaration" || scenario === "unselected source switch"
        || scenario === "duplicate declaration" || scenario === "unparseable duplicate declaration") {
        changed.marketplace.installedProviderPresets[0].baseUrl = "https://changed.example.test/v1";
        if (scenario === "duplicate declaration" || scenario === "unparseable duplicate declaration") {
          changed.marketplace.installedProviderPresets.push({ ...PROVIDER_PRESET,
            baseUrl: scenario === "duplicate declaration" ? "https://duplicate.example.test/v1" : "invalid-url" });
        }
        if (scenario === "noncanonical declaration") {
          Reflect.deleteProperty(changed.marketplace.installedProviderPresets[0], "requiresApiKey");
        }
        if (scenario === "unselected source switch") {
          const installId = randomUUID();
          await (await ContentLedger.open(ledgerPath)).stageSettingsRevision({
            ...entry,
            origin: { ...entry.origin, sourceId: "staged-source", installId, payloadDir: ledgerModule.installPayloadDir("provider", entry.name, installId) },
          }, () => {});
        }
      } else {
        delete selectors[selectionKey];
        delete changed.marketplace.contentProviderKeyRevisions?.[entry.name];
        const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
        ledger.legacySettingsSupersessions = { [selectionKey]: {
          installId: entry.origin.installId, file: `.${basename(path)}.orphan.tmp`, identity: "1:2:3",
        } };
        if (scenario === "receipt without revision") {
          ledger.settingsRevisions = ledger.settingsRevisions.filter((revision: ledgerModule.LedgerEntry) => revision.name !== entry.name);
        }
        await writeAuthorityFileAtomicAtPath(ledgerPath, JSON.stringify(ledger));
      }
      const original = Buffer.from(JSON.stringify(changed, null, 1));
      await fs.writeFile(path, original);
      const payload = join(active.packageDir(entry), "provider.json");
      const payloadBytes = readFileSync(payload);
      for (let boot = 0; boot < 2; boot++) {
        const restarted = makeSettings();
        if (scenario === "unselected source switch") {
          expect((await open(restarted)).installed("provider", entry.name)).toMatchObject({ sourceId: entry.origin.sourceId });
        }
        if (action === "fence") {
          expect(restarted.getSavedMarketplaceContentSelection()).toEqual({ status: "unavailable" });
          expect(restarted.get("marketplace").installedProviderPresets).toEqual([]);
          expect(await restarted.getSecret(key)).toBeNull();
          await expect(restarted.patch({ features: { onboardingCompleted: true } })).rejects.toThrow("recovery");
          expect(readFileSync(path)).toEqual(original);
          expect(readFileSync(payload)).toEqual(payloadBytes);
          continue;
        }
        if (boot > 0) {
          expect(restarted.get("marketplace").updateCheckIntervalMs).toBe(0);
          expect(restarted.get("features")?.onboardingCompleted).toBe(true);
        }
        await restarted.patch({ marketplace: { updateCheckIntervalMs: 0 }, features: { onboardingCompleted: true } });
        const selection = restarted.getSavedMarketplaceContentSelection();
        const repairKeys = scenario === "legacy recovery key" ? [selectionKey, legacySelection] : [selectionKey];
        expect(selection.status === "verified" && [...selection.repair?.keys() ?? []]).toEqual(repairKeys);
        expect(restarted.get("marketplace").installedProviderPresets).toEqual([other]);
        expect(await restarted.getSecret(key)).toBeNull();
        expect(await restarted.getSecret(legacyKey)).toBeNull();
        expect(await restarted.getSecret(otherKey)).toBe("unaffected-fixture-key");
        const saved = JSON.parse(readFileSync(path, "utf8")) as AppSettings;
        expect(saved.marketplace.contentSelections).not.toHaveProperty([selectionKey]);
        expect(saved.marketplace.contentProviderKeyRevisions).not.toHaveProperty([entry.name]);
        const reopened = await open(restarted);
        expect(await reopened.sweep()).toEqual([]);
        expect((await reopened.load()).loaded.map(({ entry }) => entry.name)).toEqual([other.providerId]);
        expect(readFileSync(payload)).toEqual(payloadBytes);
        if (scenario === "null selector" || scenario === "orphan receipt" || scenario === "receipt without revision") {
          expect(reopened.installed("provider", entry.name)).toMatchObject({ sourceId: null });
        }
        if (boot === 1) {
          expect(reopened.installed("provider", entry.name)).toMatchObject({ name: entry.name });
          if (action === "remove") {
            if (scenario === "legacy recovery key") {
              expect(reopened.installed("provider", legacy.providerId)).toMatchObject({ sourceId: null });
              await reopened.uninstall("provider", legacy.providerId, EMPTY_MARKETPLACE_POLICY);
              expect(await restarted.getSecret(legacyKey)).toBeNull();
            }
            if (scenario === "receipt without revision") {
              await expect(reopened.uninstall("provider", entry.name, {
                ...EMPTY_MARKETPLACE_POLICY, requiredInstalls: [{ kind: "provider", name: entry.name, source: "required-source" }],
              })).rejects.toMatchObject({ code: "PACKAGE_REQUIRED_BY_POLICY" });
            }
            const policyFor = (source: string) => ({ ...EMPTY_MARKETPLACE_POLICY, requiredInstalls: [{ kind: "provider" as const, name: entry.name, source }] });
            if (scenario === "unselected source switch") {
              await expect(reopened.uninstall("provider", entry.name, policyFor("fixture")))
                .rejects.toMatchObject({ code: "PACKAGE_REQUIRED_BY_POLICY" });
            }
            await reopened.uninstall("provider", entry.name, scenario === "unselected source switch" ? policyFor("staged-source") : EMPTY_MARKETPLACE_POLICY);
            expect(reopened.installed("provider", entry.name)).toBeNull();
            expect(restarted.getSavedMarketplaceContentSelection()).not.toHaveProperty("repair");
            expect((await reopened.load()).loaded.map(({ entry }) => entry.name)).toEqual([other.providerId]);
            const removed = makeSettings();
            expect(removed.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified" });
            expect(removed.getSavedMarketplaceContentSelection()).not.toHaveProperty("repair");
            const afterRemoval = await open(removed);
            expect(afterRemoval.installed("provider", entry.name)).toBeNull();
            expect(await afterRemoval.sweep()).toEqual([]);
            if (scenario === "unselected source switch") {
              const retained = (await ContentLedger.open(ledgerPath)).list("provider", undefined, "retained");
              expect(retained).toContainEqual(expect.objectContaining({ origin: expect.objectContaining({ sourceId: "staged-source" }) }));
            }
          }
          await reopened.install(stagedProvider(), { switchSource: action === "reinstall" && scenario !== "changed declaration" });
          expect(restarted.get("marketplace").installedProviderPresets).toEqual([other, PROVIDER_PRESET]);
          expect(await restarted.getSecret(key)).toBeNull();
        }
      }
      if (action === "fence") return;
      const backups = (await readdir(root)).filter((file) => file.endsWith(".bak"));
      expect(backups.map((file) => readFileSync(join(root, file)))).toEqual([original]);
      expect(readFileSync(payload)).toEqual(payloadBytes);
      const repaired = makeSettings();
      expect(repaired.getSavedMarketplaceContentSelection()).not.toHaveProperty("repair");
      expect(repaired.get("marketplace").installedProviderPresets).toEqual([other, PROVIDER_PRESET]);
      expect(await repaired.getSecret(key)).toBeNull();
    },
  );

  it.runIf(process.platform === "win32")("withholds a messaging declaration changed under the same selection", async () => {
    await bootFixture();
    const makeSettings = () => new SettingsService({
      userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const settings = makeSettings();
    const active = await ContentStore.open({
      root: join(root, "packages"), activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    await active.install(stagedMessaging());
    const path = settingsFilePath(root);
    const original = readFileSync(path, "utf8");
    const changed = JSON.parse(original) as AppSettings;
    changed.marketplace.installedMessagingConnections[0].summary = "Different declaration";
    await fs.writeFile(path, JSON.stringify(changed));
    expect(makeSettings().getAll().marketplace.installedMessagingConnections).toEqual([]);
    await fs.writeFile(path, original);
    expect(makeSettings().get("marketplace").installedMessagingConnections).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("upgrades original Windows settings and encrypted credentials before publishing", async () => {
    await bootFixture();
    const encryption = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "gnome_libsecret" as const,
      encryptStringAsync: async (value: string) => Buffer.from(value, "utf8"),
      decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString("utf8"), shouldReEncrypt: false }),
    };
    const options = { userDataPath: root, encryption };
    const legacy = new SettingsService(options);
    const { content } = stagedMessaging();
    if (content.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
    await legacy.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await legacy.patch({ marketplace: { installedMessagingConnections: [content.connection] } });
    const providerKey = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    await legacy.setSecret(providerKey, "legacy-provider-fixture", { requireEncrypted: true });
    const server = { id: "fixture-mcp", transport: "http", url: "https://mcp.example.test/", auth: "api-key", apiKeyHeader: "X-Fixture" } as const;
    const configPath = join(root, "mcp", "servers.json");
    const mcpKey = "mcp.server.apiKey.fixture-mcp";
    await legacy.setSecret(mcpKey, "legacy-mcp-fixture", { requireEncrypted: true });
    await writeAuthorityFileAtomicAtPath(configPath, JSON.stringify({ servers: [server] }));
    const settingsPath = settingsFilePath(root);
    const original = readFileSync(settingsPath, "utf8");
    expect(JSON.parse(original).marketplace).not.toHaveProperty("contentSelections");
    expect(JSON.parse(original).marketplace).not.toHaveProperty("contentProviderKeyRevisions");
    const ledgerPath = join(root, "packages", "ledger.json");
    expect(existsSync(ledgerPath)).toBe(false);

    const boot = async () => {
      const settings = new SettingsService({
        ...options, sealLegacyMarketplace: true,
      });
      const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
      const manager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, configPath, undefined, undefined, settings);
      expect(settings.get("marketplace").installedProviderPresets).toMatchObject([PROVIDER_PRESET]);
      expect(settings.get("marketplace").installedMessagingConnections).toMatchObject([content.connection]);
      expect(await settings.getEncryptedSecret(providerKey)).toBe("legacy-provider-fixture");
      expect(await manager.loadFromConfig({ boot: true })).toEqual([{ ...server, apiKey: "legacy-mcp-fixture" }]);
      expect(fetch).not.toHaveBeenCalled();
    };
    await boot();
    expect(JSON.parse(readFileSync(ledgerPath, "utf8")).legacySettings).toHaveProperty(["provider:fixture-router"]);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ version: 2, servers: [server] });
    expect(JSON.parse(readFileSync(configPath, "utf8")).credentials).toHaveProperty([mcpKey]);
    await boot();
    const changed = JSON.parse(original) as AppSettings;
    changed.marketplace.installedProviderPresets[0].baseUrl = "https://other.example.test/v1";
    await fs.writeFile(settingsPath, JSON.stringify(changed));
    const withheld = new SettingsService({ ...options, sealLegacyMarketplace: true });
    expect(withheld.get("marketplace").installedProviderPresets).toEqual([]);
    expect(await withheld.getSecret(providerKey)).toBeNull();
  });

  it.runIf(process.platform === "win32")("records an empty legacy inventory before a fresh Windows profile saves settings", async () => {
    await bootFixture();
    const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace: true } as const;
    new SettingsService(options);
    expect(JSON.parse(readFileSync(join(root, "packages", "ledger.json"), "utf8")).legacySettings).toEqual({});
    await fs.writeFile(settingsFilePath(root), JSON.stringify({ marketplace: { installedProviderPresets: [PROVIDER_PRESET] } }));
    expect(new SettingsService(options).get("marketplace").installedProviderPresets).toEqual([]);
  });

  it.runIf(process.platform === "win32")("refuses corrupt settings recovery through a profile junction", async () => {
    await bootFixture();
    const profile = join(fixtureRoot, "profile");
    const alias = join(fixtureRoot, "profile-alias");
    await fs.mkdir(profile);
    await fs.symlink(profile, alias, "junction");
    const corrupt = "{broken";
    await fs.writeFile(settingsFilePath(profile), corrupt);
    const settings = new SettingsService({ userDataPath: alias, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await expect(settings.patch({ marketplace: { updateCheckIntervalMs: 0 } })).rejects.toThrow("directory could not be verified");
    expect(await fs.readdir(profile)).toEqual(["ave-settings.json"]);
    expect(readFileSync(settingsFilePath(profile), "utf8")).toBe(corrupt);
  });

  it.runIf(process.platform === "win32")("refuses recovery after the profile directory is replaced with the same corrupt bytes", async () => {
    await bootFixture();
    const profile = join(fixtureRoot, "profile");
    const prior = join(fixtureRoot, "prior-profile");
    await fs.mkdir(profile);
    const corrupt = "{broken";
    await fs.writeFile(settingsFilePath(profile), corrupt);
    const settings = new SettingsService({ userDataPath: profile, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await fs.rename(profile, prior);
    await fs.mkdir(profile);
    await fs.writeFile(settingsFilePath(profile), corrupt);
    await expect(settings.patch({ marketplace: { updateCheckIntervalMs: 0 } })).rejects.toThrow("directory could not be verified");
    expect(await fs.readdir(profile)).toEqual(["ave-settings.json"]);
    expect(await fs.readdir(prior)).toEqual(["ave-settings.json"]);
  });

  it.runIf(process.platform === "win32")("isolates selected provider credentials when retirement fails", async () => {
    await bootFixture();
    const makeSettings = () => new SettingsService({
      userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const settings = makeSettings();
    const selected = await ContentStore.open({
      root: join(root, "packages"),
      activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const key = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    const { entry: first } = await selected.install(stagedProvider());
    await settings.setSecret(key, "fixture-prior-key");
    const { secretStore } = settings as unknown as {
      secretStore: { deleteMany(keys: readonly string[]): Promise<void> };
    };
    const cleanup = vi.spyOn(secretStore, "deleteMany").mockRejectedValueOnce(new Error("fixture cleanup refused"));
    const moved = { ...PROVIDER_PRESET, baseUrl: "https://new-router.example.test/v1" };
    await selected.install(stagedProvider(moved, "2.0.0", "b"));
    expect(cleanup).toHaveBeenCalledWith([`${key}.${first.origin.installId}`]);
    cleanup.mockRestore();

    const reopened = makeSettings();
    expect(reopened.get("marketplace").installedProviderPresets).toMatchObject([moved]);
    expect(await reopened.getSecret(key)).toBeNull();
    expect(await reopened.hasStoredSecret(key)).toBe(false);
    await reopened.setSecret(key, "fixture-new-key");
    expect(await makeSettings().getSecret(key)).toBe("fixture-new-key");
    expect(readFileSync(join(root, "config", "ave-secrets.json"), "utf8")).toContain(`"${key}.${first.origin.installId}"`);
  });

  it("keeps settings admission through rollback after preset secret deletion fails", async () => {
    const service = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const before = readFileSync(settingsFilePath(root), "utf8");
    const snapshot = service.getAll();
    const internals = service as unknown as {
      secretStore: { deleteMany(keys: readonly string[]): Promise<void> };
      saveSettings(settings: AppSettings): Promise<void>;
    };
    vi.spyOn(internals.secretStore, "deleteMany").mockRejectedValueOnce(new Error("secret-delete-failed"));
    const started = deferred<void>();
    const held = deferred<void>();
    const save = internals.saveSettings.bind(service);
    vi.spyOn(internals, "saveSettings").mockImplementationOnce(save).mockImplementationOnce(async (settings) => {
      started.resolve();
      await held.promise;
      await save(settings);
    });
    const pending = service.uninstallMarketplaceProviderPreset(PROVIDER_PRESET.providerId);
    const failed = expect(pending).rejects.toThrow("secret-delete-failed");
    try {
      await started.promise;
      expect(hasMarketplaceInstallInFlight()).toBe(true);
      expect(service.getAll()).toEqual(snapshot);
      expect(readFileSync(settingsFilePath(root), "utf8")).not.toBe(before);
    } finally {
      held.resolve();
      await failed;
    }
    expect(readFileSync(settingsFilePath(root), "utf8")).toBe(before);
    expect(hasMarketplaceInstallInFlight()).toBe(false);
  });

  it("refuses every public content mutator before any filesystem or activation change", async () => {
    const entry = (await store.install(staged())).entry;
    const before = readFileSync(join(root, "packages", "ledger.json"), "utf8");
    const files = await readdir(join(root, "packages"), { recursive: true });
    vi.clearAllMocks();
    setAppRelaunchRequested(true);
    const { installId } = entry.origin;
    if (!installId) throw new Error("Expected a new install identity");
    const mutators: Record<string, () => Promise<unknown>> = {
      install: () => store.install(staged()),
      uninstall: () => store.uninstall("agent-plugin", "team-kit", EMPTY_MARKETPLACE_POLICY),
      sweep: () => store.sweep(),
      approveComponents: () => store.approveComponents("team-kit", installId, []),
    };
    const reads = ["open", "list", "installed", "packageDir", "installedConsent", "load", "hasVerifiedInventory"];
    expect(members(ContentStore, store)).toEqual([...reads, ...Object.keys(mutators), ...STORE_INTERNALS].sort());
    for (const mutate of Object.values(mutators)) {
      await expect(mutate()).rejects.toMatchObject({ code: "relaunch-in-progress" });
      expect(readFileSync(join(root, "packages", "ledger.json"), "utf8")).toBe(before);
      expect(await readdir(join(root, "packages"), { recursive: true })).toEqual(files);
      expect(store.list()).toEqual([entry]);
    }
    expect(activation.activate).not.toHaveBeenCalled();
    expect(activation.deactivate).not.toHaveBeenCalled();
    expect(activation.approveComponents).not.toHaveBeenCalled();
  });

  it("refuses every public ledger mutator without changing memory or disk", async () => {
    const entry = (await store.install(staged())).entry;
    const path = join(root, "packages", "ledger.json");
    const ledger = await ContentLedger.open(path);
    const before = readFileSync(path, "utf8");
    setAppRelaunchRequested(true);
    const mutators: Record<string, () => Promise<unknown>> = {
      put: () => ledger.put({ ...entry, version: "2.0.0" }),
      remove: () => ledger.remove(entry.kind, entry.name),
    };
    expect(members(ContentLedger, ledger)).toEqual(["open", "get", "list", "hasPendingInstall", "stageSettingsRevision", "sweepSettingsRevisions", "recoverPendingInstall", ...Object.keys(mutators), ...LEDGER_INTERNALS].sort());
    for (const mutate of Object.values(mutators)) {
      await expect(mutate()).rejects.toMatchObject({ code: "relaunch-in-progress" });
      expect(ledger.list()).toEqual([entry]);
      expect(readFileSync(path, "utf8")).toBe(before);
    }
  });

  it("counts queued installs synchronously and keeps admission through activation rollback", async () => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    activation.activate.mockImplementationOnce(async () => { entered(); await held; throw new Error("activation-failed"); });
    const pending = store.install(staged());
    const failed = expect(pending).rejects.toThrow("activation-failed");
    try {
      expect(hasMarketplaceInstallInFlight()).toBe(true);
      await started;
      expect(hasMarketplaceInstallInFlight()).toBe(true);
    } finally {
      release();
      await failed;
    }
    expect(store.list()).toEqual([]);
    expect(hasMarketplaceInstallInFlight()).toBe(false);
  });

  it.runIf(process.platform === "win32")("refuses a queued install when home permissions drift before the payload phase", async () => {
    await bootFixture();
    const pending = store.install(staged());
    restamp();
    await expect(pending).rejects.toMatchObject({ reason: "permissions" });
    expect(existsSync(join(root, "packages"))).toBe(false);
    expect(activation.activate).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("refuses to write the ledger when home permissions drift during payload staging", async () => {
    await bootFixture();
    const payload = staged();
    const writer = vi.mocked(fsPromises.writeFile).mockImplementationOnce(async (...args) => {
      await (await vi.importActual<typeof fsPromises>("node:fs/promises")).writeFile(...args);
      restamp();
    });
    try {
      await expect(store.install(payload)).rejects.toMatchObject({ reason: "permissions" });
      expect(existsSync(join(root, "packages", "ledger.json"))).toBe(false);
      expect(store.list()).toEqual([]);
      expect(activation.activate).not.toHaveBeenCalled();
    } finally {
      writer.mockClear();
    }
  });

  it.runIf(process.platform === "win32")("refuses content selection after drift at the ledger commit", async () => {
    await bootFixture();
    const put = ContentLedger.prototype.put;
    const save = vi.spyOn(ContentLedger.prototype, "put").mockImplementationOnce(async function (this: ledgerModule.ContentLedger, entry, selection) {
      restamp();
      await put.call(this, entry, selection);
    });
    try {
      await expect(store.install(staged())).rejects.toMatchObject({ reason: "permissions" });
      expect(activation.activate).toHaveBeenCalledOnce();
      expect(store.list()).toEqual([]);
    } finally {
      save.mockRestore();
    }
  });
});
