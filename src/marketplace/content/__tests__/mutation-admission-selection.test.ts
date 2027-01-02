import "../../../__tests__/support/mutation-admission-mocks.js";
import { wirePackageGenerations } from "../../../__tests__/support/package-generations.js";
import { PROVIDER_PRESET, stagedMessaging, stagedProvider, registerSupplementalMutationAdmissionFixture, members, STORE_INTERNALS, LEDGER_INTERNALS } from "../../../__tests__/support/mutation-admission-fixture.js";
import { readdir, rm } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import * as homeTrust from "../../../shared/ave-home-trust.js";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import { hasMarketplaceInstallInFlight } from "../../app/install-lifecycle.js";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService, settingsFilePath, type AppSettings } from "../../../data/settings-store.js";
import { persistRouteModelList } from "../../../engine/llm/model-list.js";
import { resolveMainActiveChatModel } from "../../../engine/turn/active-chat-model.js";
import { buildProvider } from "../../../engine/turn/provider.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { activeLlmRouteModel } from "../../../shared/llm-vendor-defaults.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as aveHome from "../../../shared/ave-home.js";
import { createContentActivation, loadInstalledContent } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { writeAuthorityFileAtomicAtPath, writeFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import * as featureNamespace from "../../../main/storage/feature-namespace.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { AgentPluginHookRuntime } from "../agent-plugin-hook-runtime.js";
import { AgentPluginMcpRuntime } from "../agent-plugin-mcp-runtime.js";
import { boundBundledCredential, bundledCredentialDeclaration, bundledCredentialKey } from "../../../mcp/bundled-credential.js";

const { ContentStore, stageLocalAgentPlugin } = storeModule;
const { ContentLedger } = ledgerModule;

const SETTINGS_OBSERVERS = ["getAll", "get", "getSaved", "getSavedSkillMemoryGeneration", "isMarketplaceContentWithheld", "getProviderConfigRevision", "getSecretGeneration", "isSecretIdentityUsable",
  "assertRead", "onLeaseStateChanged", "onChanged", "getPluginConfig", "getSecret", "getSecrets", "getEncryptedSecret", "hasStoredSecret", "hasAnyStoredSecret", "isSecretStorageEncrypted",
  "loadedMainLayout", "getDamagedCopy", "getSettingsFilePath", "getSavedMarketplaceContentSelection", "assertMarketplaceContentSelectionChange", "marketplaceProviderCredentialRevision"];
const SETTINGS_OTHER_WRITES = ["migrateSecrets", "deleteRetiredLlmVendorApiKeys", "deleteUnusedProviderKeys",
  "replaceLlm", "setPluginConfig", "deletePluginConfig", "setSecret", "deleteSecret", "deletePluginSecrets"];
const SETTINGS_INTERNALS = ["options", "load", "readAgain", "readFailure", "startUnread", "changeListeners", "damagedCopy", "savedSkillMemoryGeneration", "notifySavedChange", "providerConfigRevision", "secretGenerations", "observedSecretFingerprint",
  "observedSecretMutation", "secretMutationRegressed", "leaseStateListeners", "readSecretFingerprint", "identityFingerprint",
  "notifyLeaseState", "providerConfigChanged", "secretStateChanged", "secretStatesChanged", "settingsPath", "secretsPath",
  "secretStore", "settings", "saved", "unsaved", "saving", "withheldSecretKeys", "restoringSecretKeys", "invalidatingSecretKeys",
  "reenteredSecretKeys", "writtenReentries", "patchSettings", "replaceMarketplaceProviderPresets", "commitPresetKeyInvalidation",
  "deleteMarketplaceProviderPresetSecretsAtomically", "enteredForApplied", "deleteMarketplaceProviderPresetSecrets",
  "isRetiredLlmCredential", "unusedProviderKeys", "providerContentCredentialKey", "pendingMarketplaceContent", "visibleMarketplace", "preservePendingMarketplaceContent", "isMarketplaceSelectionUnavailable", "assertSavedSettingsReadable", "assertMarketplaceContentRecovered", "secretReadable", "deleteWithheldSecrets", "loadSettings", "commit", "drain", "applyAdmittedWrites", "saveSettings", "mainLayoutAsLoaded", "loadedMarker", "marketplaceSelection", "contentRepair", "settingsRecovery", "settingsRecoverySourceMatches"];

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
  const mutationFixture = registerSupplementalMutationAdmissionFixture();
  const { activation, bootStore: bootFixture, restamp } = mutationFixture;
  it.runIf(process.platform === "win32").each([
    "missing", "unreadable", "unmatched", "malformed", "malformed credential", "missing declaration",
  ] as const)(
    "retains a provider payload and credential through two boots with %s settings",
    async (failure) => {
      await bootFixture();
      const makeSettings = () => new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const packageRoot = join(mutationFixture.root, "packages");
      const makeRuntime = (settingsService: SettingsService) => loadInstalledContent({
        settingsService,
        mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch), pluginBundleLifecycle: wirePackageGenerations(),
        getMainWindow: () => null,
      } as unknown as IpcDeps, "token", packageRoot);
      const settings = makeSettings();
      const runtime = await makeRuntime(settings);
      const { entry } = await runtime.store.install(stagedProvider());
      const credential = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
      await settings.setSecret(credential, "fixture-selected-key");
      const settingsPath = settingsFilePath(mutationFixture.root);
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
    const makeSettings = () => new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    const packageRoot = join(mutationFixture.root, "packages");
    const makeRuntime = (settingsService: SettingsService) => loadInstalledContent({
      settingsService,
      mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch), pluginBundleLifecycle: wirePackageGenerations(),
      getMainWindow: () => null,
    } as unknown as IpcDeps, "token", packageRoot);

    const settings = makeSettings();
    const installed = await makeRuntime(settings);
    const { entry } = await installed.store.install(stagedProvider());
    const credential = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    await settings.setSecret(credential, "fixture-selected-key");
    const settingsPath = settingsFilePath(mutationFixture.root);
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
    // The settings are readable again and select nothing; the provider is withheld by its name.
    expect(reopened.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: {} });
    expect(await reopened.hasStoredSecret(credential)).toBe(false);
    expect(await reopened.getSecret(credential)).toBeNull();
    const withheld = await makeRuntime(reopened);
    expect(withheld.store.list()).toEqual([]);
    expect((await withheld.store.load()).loaded).toEqual([]);
    expect(withheld.store.lifecycle()).toMatchObject([{ state: "withheld-ambiguous", target: { name: entry.name } }]);
    await expect(withheld.store.install(stagedProvider())).rejects.toThrow("recovery");
    await expect(reopened.installMarketplaceProviderPreset(PROVIDER_PRESET)).rejects.toThrow("recovery");
    expect(readFileSync(ledgerPath)).toEqual(ledger);
    expect(existsSync(installed.store.packageDir(entry))).toBe(true);
    const backups = (await readdir(mutationFixture.root)).filter((name) => name.startsWith("ave-settings.json.corrupt-") && name.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    expect(backups.map((backup) => readFileSync(join(mutationFixture.root, backup)))).toEqual([corrupt]);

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
      const makeSettings = () => new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const packageRoot = join(mutationFixture.root, "packages");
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
        mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch), pluginBundleLifecycle: wirePackageGenerations(),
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
      expect(readFileSync(predecessorFile)).toEqual(predecessorBytes);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8")).settingsRevisions).toEqual([predecessor, selected]);
    },
  );

  it.runIf(process.platform === "win32")("loads selected content while retaining a damaged retired payload", async () => {
    await bootFixture();
    const packageRoot = join(mutationFixture.root, "packages");
    const makeSettings = () => new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption });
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
      mcpManager: new McpManager(new McpGovernance(), new ToolRegistry(), fetch), pluginBundleLifecycle: wirePackageGenerations(),
      getMainWindow: () => null,
    } as unknown as IpcDeps, "token", packageRoot);
    const revisions = () => JSON.parse(readFileSync(join(packageRoot, "ledger.json"), "utf8")).settingsRevisions;
    for (let i = 0; i < 2; i++) {
      const { store: reopened } = await boot();
      const { loaded, broken } = await reopened.load();
      expect(loaded.map(({ entry }) => entry)).toEqual([provider, messaging]);
      expect(broken).toEqual([]);
      expect(readFileSync(retiredFile)).toEqual(damaged);
      expect(existsSync(active.packageDir(retiredMessaging))).toBe(true);
      expect(revisions()).toEqual([retired, provider, retiredMessaging, messaging]);
    }

    await fs.writeFile(retiredFile, original);
    await boot();
    expect(existsSync(active.packageDir(retired))).toBe(true);
    expect(revisions()).toEqual([retired, provider, retiredMessaging, messaging]);
  });

  it.runIf(process.platform === "win32").each(["pending review", "unmatched selector", "authority lost during install preparation"] as const)(
    "refuses %s before writing any marketplace payload or ledger bytes",
    async (failure) => {
      await bootFixture();
      const settings = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
      const packageRoot = join(mutationFixture.root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const activation = createContentActivation({ settingsService: settings } as IpcDeps);
      const first = await ContentStore.open({
        root: packageRoot, activation, settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
      });
      const { entry } = await first.install(stagedProvider());
      const ledgerBytes = readFileSync(ledgerPath, "utf8");
      const settingsBytes = readFileSync(settingsFilePath(mutationFixture.root), "utf8");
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
          expect(readFileSync(settingsFilePath(mutationFixture.root), "utf8")).toBe(settingsBytes);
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
    const settings = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    const packageRoot = join(mutationFixture.root, "packages");
    const ledgerPath = join(packageRoot, "ledger.json");
    const activation = createContentActivation({ settingsService: settings } as IpcDeps);
    const active = await ContentStore.open({
      root: packageRoot, activation, settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const { entry } = await active.install(stagedProvider());
    const settingsBytes = readFileSync(settingsFilePath(mutationFixture.root), "utf8");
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
      expect(readFileSync(settingsFilePath(mutationFixture.root), "utf8")).toBe(settingsBytes);
      expect(active.list()).toEqual([entry]);
      expect(existsSync(active.packageDir(entry))).toBe(true);
    } finally {
      pending.mockRestore();
      commit.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("preserves malformed marketplace selectors through an unrelated save attempt", async () => {
    await bootFixture();
    const path = settingsFilePath(mutationFixture.root);
    const original = JSON.stringify({ marketplace: { contentSelections: { [`provider:${PROVIDER_PRESET.providerId}`]: true } } });
    await fs.writeFile(path, original);
    const settings = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await expect(settings.set("features", { ...settings.get("features"), automaticSkillMemory: false })).rejects.toThrow("Marketplace content recovery");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it.runIf(process.platform === "win32")("withholds queued settings candidates through a refused save", async () => {
    await bootFixture();
    const makeSettings = () => new SettingsService({
      userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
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
    const options = { userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" as const };
    const original = new SettingsService(options);
    await original.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await original.setSecret(marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId), "fixture-secret");
    const ledgerPath = join(mutationFixture.root, "packages", "ledger.json");
    await fs.mkdir(join(mutationFixture.root, "packages"), { recursive: true });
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
    // Seed the v1 journal with a messaging entry from the store writer.
    const { entry: prior } = await mutationFixture.store.install(stagedMessaging());
    const installId = "20000000-1000-4000-8000-100000000000";
    const candidate = { ...prior, origin: { ...prior.origin, installId, payloadDir: ledgerModule.installPayloadDir(prior.kind, prior.name, installId) } };
    for (const entry of [prior, candidate]) await fs.mkdir(mutationFixture.store.packageDir(entry), { recursive: true });
    const ledgerPath = join(mutationFixture.root, "packages", "ledger.json");
    await writeFileAtomicAtPath(ledgerPath, JSON.stringify({ version: 1, packages: [candidate], pendingInstall: { installId, previous: prior } }));
    const makeSettings = () => new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await writeFileAtomicAtPath(settingsFilePath(mutationFixture.root), JSON.stringify({ marketplace: { installedMessagingConnections: [{
      connectionId: prior.name, label: "Unverified candidate", summary: "Fixture", pairing: "one-time-code",
      credentials: [{ key: "token", label: "Token", secret: true }],
    }] } }));
    const settings = makeSettings();
    expect(settings.getAll().marketplace.installedMessagingConnections).toEqual([]);
    expect(settings.get("marketplace").installedMessagingConnections).toEqual([]);
    const reopened = await ContentStore.open({ root: join(mutationFixture.root, "packages"), activation });
    expect(reopened.list()).toEqual([]);
    expect(await reopened.sweep()).toEqual([]);
    for (const entry of [prior, candidate]) expect(existsSync(mutationFixture.store.packageDir(entry))).toBe(true);
    await settings.patch({ marketplace: { installedMessagingConnections: [] } });
    expect(makeSettings().get("marketplace").installedMessagingConnections).toEqual([]);
    expect(JSON.parse(readFileSync(settingsFilePath(mutationFixture.root), "utf8")).marketplace.installedMessagingConnections).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("retains the live hook and encrypted predecessor key through a refused agent plugin selection", async () => {
    await bootFixture();
    const encryption = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "gnome_libsecret" as const,
      encryptStringAsync: async (value: string) => Buffer.from(value, "utf8"),
      decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString("utf8"), shouldReEncrypt: false }),
    };
    const makeSettings = () => new SettingsService({ userDataPath: mutationFixture.root, encryption });
    const settings = makeSettings();
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const manager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settings);
    const hooks = new ScriptHookManager();
    const hookRuntime = new AgentPluginHookRuntime(hooks, wirePackageGenerations(hooks));
    const mcpRuntime = new AgentPluginMcpRuntime(manager, wirePackageGenerations(manager));
    const activation = createContentActivation({ settingsService: settings } as IpcDeps, mcpRuntime, hookRuntime);
    const options = { root: join(mutationFixture.root, "packages"), activation };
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
    const secretPath = join(mutationFixture.root, "config", "ave-secrets.json");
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
      aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(mutationFixture.root));
      expect(await makeSettings().getEncryptedSecret(key)).toBe(previous);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
      await manager.disconnectAll();
    }
  });

  it("classifies every exported store and ledger member", async () => {
    const storeReads = ["open", "list", "installed", "packageDir", "installedConsent", "load", "hasVerifiedInventory", "hasCurrentInventory", "hasRecoveryHold", "restartEndsPause", "lifecycle"];
    const storeWrites = ["install", "uninstall", "sweep", "approveComponents"];
    const ledgerReads = ["open", "get", "list", "hasPendingInstall", "shared", "current", "settingsSnapshot", "assertSourceUsable", "lifecycle", "states", "leftovers", "restartEndsPause", "selectionDurable"];
    const ledgerWrites = ["put", "remove", "stageSettingsRevision", "settingsPredecessor", "discardRefusedRevision", "recoverPendingInstall", "collectRetiredPayload", "discardInstallCandidate", "sweepRetired", "removeLeftover", "collectLeftover"];
    const ledger = await ContentLedger.open(join(mutationFixture.root, "packages", "ledger.json"));
    expect(members(ContentStore, mutationFixture.store)).toEqual([...storeReads, ...storeWrites, ...STORE_INTERNALS].sort());
    expect(members(ContentLedger, ledger)).toEqual([...ledgerReads, ...ledgerWrites, ...LEDGER_INTERNALS].sort());
    expect(Object.keys(storeModule).sort()).toEqual(["ContentStore", "stageAgentPluginRecord", "stageContentPackage", "stageLocalAgentPlugin", "stagedConsent"].sort());
    expect(Object.keys(ledgerModule).sort()).toEqual([
      "ContentLedger", "HOST_PACKAGE_RECORDS", "agentPluginDataUnreachable", "clearRepairedIdentities", "collectRecoveryIdentities", "contentInventoryAccounted", "contentInventoryEstablished", "contentLedgerOrigins", "contentStorageName", "absentLedgerInventory", "installPayloadDir", "isSettingsOwnedContent", "ledgerSettingsNames",
      "recordLegacySettingsSupersession", "requiresAgentPluginReceipt", "hasSettingsRepairIntent", "settingsRepairProof", "settingsSelectionsResolve", "sourceHasNoRetainedContent", "updateRecoveryIdentities",
    ].sort());
  });

  it("classifies every settings member including installed package writers", async () => {
    const service = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.patch({});
    expect(members(SettingsService, service)).toEqual([
      ...SETTINGS_OBSERVERS, ...SETTINGS_OTHER_WRITES, ...SETTINGS_INTERNALS, ...Object.keys(settingsMutators(service)),
      "captureRecovery", "heldSettingsRepairProof", "prepareHeldSettingsRepair", "managedMarketplace", "recoveryRecord", "settingsSource",
    ].sort());
  });

  it("refuses every settings installed package mutator without changing memory or disk", async () => {
    const service = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const before = readFileSync(settingsFilePath(mutationFixture.root), "utf8");
    const snapshot = service.getAll();
    setAppRelaunchRequested(true);
    for (const mutate of Object.values(settingsMutators(service))) {
      await expect(mutate()).rejects.toMatchObject({ code: "relaunch-in-progress" });
      expect(service.getAll()).toEqual(snapshot);
      expect(readFileSync(settingsFilePath(mutationFixture.root), "utf8")).toBe(before);
    }
  });

  it("counts every settings installed package mutator until its save completes", async () => {
    const service = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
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
    const service = new SettingsService({ userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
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
        userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
      });
      const settings = makeSettings();
      const active = await ContentStore.open({
        root: join(mutationFixture.root, "packages"), activation: createContentActivation({ settingsService: settings } as IpcDeps),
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
      const path = settingsFilePath(mutationFixture.root);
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

  it.runIf(process.platform === "win32").each([
    ["a model list arrives", (settings) => persistRouteModelList(settings, { vendor: "openai", baseUrl: "https://api.openai.com/v1" }, {
      ok: true, vendor: "openai", endpoint: "https://api.openai.com/v1/models", models: ["own-model"], fetchedAt: new Date().toISOString(),
    })],
    ["a model is pinned", (settings) => settings.patch({ llm: { pinnedModels: ["api:openai\nown-model"] } })],
    ["the catalog refresh is switched off", (settings) => settings.patch({ llm: { modelCatalogRefresh: "off" } })],
  ] satisfies [string, (settings: SettingsService) => Promise<unknown>][])("keeps a withheld provider selected when %s", async (_save, save) => {
    await bootFixture();
    const makeSettings = () => new SettingsService({
      userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const open = (settings: SettingsService) => ContentStore.open({
      root: join(mutationFixture.root, "packages"), activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const provider = (settings: SettingsService) =>
      buildProvider({ settingsService: settings, providerFetch: () => fetch } as unknown as Parameters<typeof buildProvider>[0]);
    const presetId = PROVIDER_PRESET.providerId;
    const settings = makeSettings();
    await (await open(settings)).install(stagedProvider());
    await settings.setSecret(marketplaceProviderPresetSecretKey(presetId), "preset-fixture-key");
    await settings.setSecret("llm.apiKey.openai", "openai-fixture-key");
    await settings.patch({ llm: {
      provider: "openai-compatible", marketplaceProviderPresetId: presetId,
      vendors: { openai: { model: "own-model" }, "openai-compatible": { presetModels: { [presetId]: "chosen" } } },
    } });
    const path = settingsFilePath(mutationFixture.root);
    const changed = JSON.parse(readFileSync(path, "utf8")) as AppSettings;
    changed.marketplace.installedProviderPresets = [{ ...PROVIDER_PRESET, baseUrl: "https://other.example.test/v1" }];
    await fs.writeFile(path, JSON.stringify(changed));

    const withheld = makeSettings();
    await save(withheld);
    for (const current of [withheld, makeSettings()]) {
      expect(current.get("llm")).toMatchObject({ provider: "openai-compatible", marketplaceProviderPresetId: presetId });
      expect(await provider(current)).toBeNull();
      expect(await resolveMainActiveChatModel(current)).toEqual({ kind: "none", reason: "provider-withheld" });
    }

    const reopened = makeSettings();
    await (await open(reopened)).install(stagedProvider(), { repair: true });
    await reopened.setSecret(marketplaceProviderPresetSecretKey(presetId), "preset-fixture-key");
    expect(activeLlmRouteModel(reopened.get("llm"))).toBe("chosen");
    expect((await provider(reopened))?.vendor).toBe("openai-compatible");
    expect(await resolveMainActiveChatModel(reopened)).toMatchObject({ kind: "api", marketplaceProviderPresetId: presetId, model: "chosen" });
    await reopened.patch({ llm: { provider: "openai" } });
    expect(reopened.get("llm").marketplaceProviderPresetId).toBeUndefined();
    expect((await provider(reopened))?.vendor).toBe("openai");
    await reopened.patch({ llm: { provider: "openai-compatible", marketplaceProviderPresetId: presetId } });
    await (await open(reopened)).uninstall("provider", presetId, EMPTY_MARKETPLACE_POLICY);
    expect(await resolveMainActiveChatModel(reopened)).toEqual({ kind: "none", reason: "no-model-selected" });
  });

  it.runIf(process.platform === "win32")("says the selected provider is withheld when the ledger cannot be read", async () => {
    await bootFixture();
    const packageRoot = join(mutationFixture.root, "packages");
    const makeSettings = () => new SettingsService({
      userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const presetId = PROVIDER_PRESET.providerId;
    const settings = makeSettings();
    await (await ContentStore.open({
      root: packageRoot, activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    })).install(stagedProvider());
    await settings.setSecret("llm.apiKey.openai", "openai-fixture-key");
    await settings.patch({ llm: { provider: "openai-compatible", marketplaceProviderPresetId: presetId } });
    await fs.writeFile(join(packageRoot, "ledger.json"), "{");

    const damaged = makeSettings();
    expect(damaged.get("marketplace").installedProviderPresets).toEqual([]);
    expect(await resolveMainActiveChatModel(damaged)).toEqual({ kind: "none", reason: "provider-withheld" });
  });

  it.runIf(process.platform === "win32")("preserves a selected preset across boots with an unproven removal", async () => {
    await bootFixture();
    const packageRoot = join(mutationFixture.root, "packages");
    const makeSettings = () => new SettingsService({
      userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const open = (settings: SettingsService) => ContentStore.open({
      root: packageRoot, activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const settings = makeSettings();
    await settings.patch({ marketplace: { updateCheckIntervalMs: 0 } });
    const path = settingsFilePath(mutationFixture.root);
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
      const packageRoot = join(mutationFixture.root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const path = settingsFilePath(mutationFixture.root);
      const name = PROVIDER_PRESET.providerId;
      const selectionKey = `provider:${name}`;
      const key = marketplaceProviderPresetSecretKey(name);
      const options = { userDataPath: mutationFixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
      const initial = new SettingsService(options);
      await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
      await initial.setSecret(key, "unverified-fixture-key");
      const original = Buffer.from(JSON.stringify({ marketplace: { contentSelections: { [selectionKey]: null } } }));
      await fs.writeFile(path, original);
      if (currentCatalog) {
        const source = join(mutationFixture.root, "marketplaces", "fixture");
        const dir = join(source, "snapshots");
        const pin = stagedProvider().plan.snapshotCommit;
        await fs.mkdir(dir, { recursive: true });
        await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({ pinnedCommit: pin, enabled: true }));
        await fs.writeFile(join(dir, `${pin}.json`), "current catalog");
      }
      const reopen = async () => {
        const settings = new SettingsService({ ...options, sealLegacyMarketplace: true });
        const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch);
        const deps = { settingsService: settings, mcpManager, pluginBundleLifecycle: wirePackageGenerations(mcpManager),
          getMainWindow: () => null } as unknown as IpcDeps;
        const { store: content } = await loadInstalledContent(deps, "token", packageRoot);
        return { settings, content };
      };

      const first = await reopen();
      const firstSelection = first.settings.getSavedMarketplaceContentSelection();
      expect(firstSelection.status === "verified" && [...firstSelection.repair?.keys() ?? []]).toEqual([selectionKey]);
      expect(first.content.installed("provider", name)).toBeNull();
      expect(first.content.lifecycle()).toMatchObject([{ state: "withheld-ambiguous", target: { name } }]);
      expect((await first.content.load()).loaded).toEqual([]);
      expect(await first.content.sweep()).toEqual([]);
      expect(await first.settings.getSecret(key)).toBeNull();
      await first.settings.patch({ features: { onboardingCompleted: true } });
      expect(existsSync(ledgerPath)).toBe(false);

      const repair = () => action === "remove"
        ? first.content.uninstall("provider", name, EMPTY_MARKETPLACE_POLICY)
        : first.content.install(stagedProvider(), { repair: true });
      const conflict = join(packageRoot, "provider", name);
      const payloadDir = join(conflict, "1.0.0");
      const evidence = join(payloadDir, "provider.json");
      await fs.mkdir(payloadDir, { recursive: true });
      await fs.writeFile(evidence, "unverified payload");
      if (action === "reinstall") {
        await expect(repair()).rejects.toThrow("recovery");
        expect(readFileSync(evidence, "utf8")).toBe("unverified payload");
        expect(existsSync(ledgerPath)).toBe(false);
        await rm(conflict, { recursive: true });
      }
      await repair();
      expect(existsSync(conflict)).toBe(action === "reinstall");

      const backups = (await readdir(mutationFixture.root)).filter((file) => file.endsWith(".bak"));
      expect(backups.map((file) => readFileSync(join(mutationFixture.root, file)))).toEqual([original]);
      const { settings, content } = await reopen();
      expect(settings.get("features")?.onboardingCompleted).toBe(true);
      expect(content.hasVerifiedInventory()).toBe(true);
      const selection = settings.getSavedMarketplaceContentSelection();
      expect(selection).toMatchObject({ status: "verified" });
      expect(selection).not.toHaveProperty("repair");
      const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
      expect(ledger.selectionPublication).toBe("write-through");
      expect(ledger).not.toHaveProperty("settingsRepairs");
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

});
