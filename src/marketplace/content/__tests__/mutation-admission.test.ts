import { useConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { mkdtemp, readdir, rm } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { chmodSync, existsSync, promises as fs, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { migrateAveHomeConfiguration } from "../../../shared/ave-home-configuration.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../../../shared/ave-home-trust.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import { hasMarketplaceInstallInFlight } from "../../app/install-lifecycle.js";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService, settingsFilePath, type AppSettings } from "../../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as aveHome from "../../../shared/ave-home.js";

import { loadInstalledContent } from "../../../ipc/domains/marketplace-content.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { revocationRegistry } from "../../../plugins/revocation/revocation-registry.js";
import { ToolRegistry } from "../../../tools/registry.js";
import type { IpcDeps } from "../../../ipc/types.js";

const { ContentStore, stageLocalAgentPlugin } = storeModule;
const { ContentLedger } = ledgerModule;

vi.mock("node:fs/promises", { spy: true });

function members(type: { prototype: object }, instance: object): string[] {
  return [...Object.getOwnPropertyNames(type), ...Object.getOwnPropertyNames(type.prototype), ...Object.getOwnPropertyNames(instance)]
    .filter((name) => !["length", "name", "prototype", "constructor"].includes(name)).sort();
}

const STORE_INTERNALS = ["queue", "options", "ledger", "serialize", "mutate", "removeWhenRetired", "assertClaimFree", "loadOne"];
const LEDGER_INTERNALS = ["path", "entries", "write", "pendingReview", "reloadIfPending", "pendingInstall", "entriesAfterRecovery", "version"];
const SETTINGS_OBSERVERS = ["getAll", "get", "getSaved", "getSavedSkillMemoryGeneration", "getProviderConfigRevision", "getSecretGeneration", "isSecretIdentityUsable",
  "onLeaseStateChanged", "onChanged", "getPluginConfig", "getSecret", "getEncryptedSecret", "hasStoredSecret", "isSecretStorageEncrypted",
  "loadedMainLayout", "getSettingsFilePath"];
const SETTINGS_OTHER_WRITES = ["migrateSecrets", "deleteRetiredLlmVendorApiKeys",
  "replaceLlm", "setPluginConfig", "deletePluginConfig", "setSecret", "deleteSecret", "deletePluginSecrets"];
const SETTINGS_INTERNALS = ["changeListeners", "savedSkillMemoryGeneration", "notifyFeaturesSaved", "providerConfigRevision", "secretGenerations", "observedSecretFingerprint",
  "observedSecretMutation", "secretMutationRegressed", "leaseStateListeners", "readSecretFingerprint", "identityFingerprint",
  "notifyLeaseState", "providerConfigChanged", "secretStateChanged", "secretStatesChanged", "settingsPath", "secretsPath",
  "secretStore", "settings", "saved", "unsaved", "saving", "withheldSecretKeys", "restoringSecretKeys", "invalidatingSecretKeys",
  "reenteredSecretKeys", "writtenReentries", "patchSettings", "replaceMarketplaceProviderPresets", "commitPresetKeyInvalidation",
  "deleteMarketplaceProviderPresetSecretsAtomically", "enteredForApplied", "deleteMarketplaceProviderPresetSecrets",
  "isRetiredLlmCredential", "secretReadable", "deleteWithheldSecrets", "loadSettings", "commit", "drain", "applyAdmittedWrites", "saveSettings", "mainLayoutAsLoaded"];

const PROVIDER_PRESET = {
  providerId: "fixture-router", label: "Fixture Router", baseUrl: "https://router.example.test/v1",
  defaultModel: "fixture", modelOptions: ["fixture"], requiresApiKey: true,
};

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
    await rm(fixtureRoot, { recursive: true, force: true });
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
      expect(activation.activate).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      open.mockRestore();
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
    if (!failedEntry) throw new Error("Interrupted install should be recorded");
    expect(existsSync(store.packageDir(failedEntry))).toBe(true);
    if (prior) expect(existsSync(store.packageDir(prior))).toBe(true);
    const path = join(root, "packages", "ledger.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      version: 1,
      packages: [failedEntry],
      pendingInstall: { installId: failedEntry.origin.installId, previous: prior ?? null },
    });
    expect((await ContentLedger.open(path)).get(candidate.plan.kind, candidate.plan.name)).toEqual(prior);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(root));
    const reopened = await ContentStore.open({ root: join(root, "packages"), activation });
    expect(reopened.list()).toEqual(prior ? [prior] : []);
    expect((await ContentLedger.open(path)).get(candidate.plan.kind, candidate.plan.name)).toEqual(prior);
    await reopened.sweep();
    expect(existsSync(store.packageDir(failedEntry))).toBe(false);
    if (prior) expect(existsSync(store.packageDir(prior))).toBe(true);
  });

  it("classifies every exported store and ledger member", async () => {
    const storeReads = ["open", "list", "installed", "packageDir", "installedConsent", "load"];
    const storeWrites = ["install", "uninstall", "sweep", "approveComponents"];
    const ledgerReads = ["open", "get", "list", "hasRecordedInstall", "hasPendingInstall", "assertNoPendingInstall"];
    const ledgerWrites = ["put", "remove", "finishPendingInstall", "recoverPendingInstall"];
    const ledger = await ContentLedger.open(join(root, "packages", "ledger.json"));
    expect(members(ContentStore, store)).toEqual([...storeReads, ...storeWrites, ...STORE_INTERNALS].sort());
    expect(members(ContentLedger, ledger)).toEqual([...ledgerReads, ...ledgerWrites, ...LEDGER_INTERNALS].sort());
    expect(Object.keys(storeModule).sort()).toEqual(["ContentStore", "stageAgentPluginRecord", "stageContentPackage", "stageLocalAgentPlugin", "stagedConsent"].sort());
    expect(Object.keys(ledgerModule).sort()).toEqual(["ContentLedger", "contentLedgerOrigins", "contentStorageName", "installPayloadDir", "requiresAgentPluginReceipt"].sort());
  });

  it("classifies every settings member including installed package writers", async () => {
    const service = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.patch({});
    expect(members(SettingsService, service)).toEqual([
      ...SETTINGS_OBSERVERS, ...SETTINGS_OTHER_WRITES, ...SETTINGS_INTERNALS, ...Object.keys(settingsMutators(service)),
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
    const mutators: Record<string, () => Promise<unknown>> = {
      install: () => store.install(staged()),
      uninstall: () => store.uninstall("agent-plugin", "team-kit", EMPTY_MARKETPLACE_POLICY),
      sweep: () => store.sweep(),
      approveComponents: () => store.approveComponents("team-kit", entry.origin.installId!, []),
    };
    const reads = ["open", "list", "installed", "packageDir", "installedConsent", "load"];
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
    expect(members(ContentLedger, ledger)).toEqual(["open", "get", "list", "hasRecordedInstall", "hasPendingInstall", "assertNoPendingInstall", "finishPendingInstall", "recoverPendingInstall", ...Object.keys(mutators), ...LEDGER_INTERNALS].sort());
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

  it.runIf(process.platform === "win32")("refuses activation when home permissions drift after the ledger is written", async () => {
    const check = vi.spyOn(aveHome, "assertAveHomeAcceptsInstalls");
    const put = ContentLedger.prototype.put;
    const save = vi.spyOn(ContentLedger.prototype, "put").mockImplementationOnce(async function (this: ledgerModule.ContentLedger, entry, previous) {
      await put.call(this, entry, previous);
      check.mockImplementation(() => { throw new Error("home permissions drifted"); });
    });
    try {
      await expect(store.install(staged())).rejects.toThrow("home permissions drifted");
      expect(activation.activate).not.toHaveBeenCalled();
      expect(store.list()).toEqual([]);
    } finally {
      save.mockRestore();
      check.mockRestore();
    }
  });
});
