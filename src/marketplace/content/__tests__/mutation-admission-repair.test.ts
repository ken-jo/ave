import "../../../__tests__/support/mutation-admission-mocks.js";
import { PROVIDER_PRESET, stagedMessaging, stagedProvider, registerSupplementalMutationAdmissionFixture, members, STORE_INTERNALS, LEDGER_INTERNALS } from "../../../__tests__/support/mutation-admission-fixture.js";
import { readdir } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import * as homeTrust from "../../../shared/ave-home-trust.js";
import { dirname, basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import { hasMarketplaceInstallInFlight } from "../../app/install-lifecycle.js";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService, type AppSettings } from "../../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { createContentActivation, loadInstalledContent } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { writeAuthorityFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import { AuthRedirectCatchers } from "../../../main/auth-redirect-catcher.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { wirePackageGenerations } from "../../../__tests__/support/package-generations.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { bundledConfigId } from "../../../mcp/bundled-credential.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

const { ContentStore, stageLocalAgentPlugin } = storeModule;
const { ContentLedger } = ledgerModule;

withSourceHostResources();

describe("installed content mutation admission", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();
  const { activation, staged, bootStore: bootFixture, restamp } = fixture;
  it.runIf(process.platform === "win32").each([
    ["remove", "payload and indexed grant"], ["reinstall", "payload and indexed grant"],
    ["remove", "payload"], ["reinstall", "indexed grant"], ["remove", "snapshot"],
  ] as const)(
    "refuses first settings repair via %s with retained %s across two boots",
    async (action, evidence) => {
      await bootFixture();
      const packageRoot = join(fixture.root, "packages");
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
        const { entry } = await fixture.store.install(plugin);
        const path = join(fixture.store.packageDir(entry), "mcp.json");
        retained = { path, bytes: readFileSync(path) };
        await fs.unlink(ledgerPath);
      }
      if (evidence === "snapshot") {
        const source = join(fixture.root, "marketplaces", "Fixture");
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
      await fs.writeFile(seedableSettingsFile(), JSON.stringify({ marketplace: { contentSelections: { [selectionKey]: null } } }));

      const id = bundledConfigId({ kind: "agent-plugin", name: "team-kit" }, "notes");
      const grantKey = "mcp.oauth.fixture-grant";
      const indexKey = "mcp.oauth.index";
      const index = JSON.stringify({ [id]: grantKey });
      const secrets = new Map(hasGrant ? [[grantKey, "fixture grant"], [indexKey, index]] : []);
      const deleteSecret = vi.fn(async (key: string) => { secrets.delete(key); });
      const offline = async () => { throw new Error("Unexpected OAuth request"); };
      const boot = async () => {
        const settings = new SettingsService({ userDataPath: fixture.root, encryption: unavailableSecretEncryption, sealLegacyMarketplace: true });
        const manager = new McpManager(new McpGovernance(), new ToolRegistry(), offline, join(fixture.root, "mcp", "servers.json"),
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
          pluginBundleLifecycle: wirePackageGenerations(manager), getMainWindow: () => null } as unknown as IpcDeps, "token", packageRoot);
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
        // A missing ledger cannot prove absence when a payload or historical snapshot survives.
        // The committed-selector rule in docs/architecture/architecture.md keeps the repair withheld.
        expect.soft(selection.status).toBe(retained ? "unavailable" : "verified");
        expect.soft(selection.status !== "missing" && [...selection.repair?.keys() ?? []]).toEqual([selectionKey]);
        expect.soft(content.lifecycle()).toContainEqual(expect.objectContaining({
          state: "withheld-ambiguous", target: expect.objectContaining({ kind: "provider", name, canRepair: false }),
        }));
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
    "opens a source-free settings tombstone on %s across two boots",
    async (platform) => {
      await bootFixture();
      const ledgerPath = join(fixture.root, "packages", "ledger.json");
      const { entry } = await fixture.store.install(stagedProvider());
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
          expect((await ContentLedger.open(ledgerPath)).list()).toEqual([entry]);
        } finally {
          platformSpy.mockRestore();
          inputSpy.mockRestore();
        }
      }
    },
  );

  it("limits source-free tombstones to staged settings revisions", () => {
    const ledger = readFileSync(new URL("../ledger.ts", import.meta.url), "utf8");
    expect(ledger).toMatch(/const sourceFreeRemoval = settingsRevision && isRecord\(binding\) && binding.removed === true/);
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
      const packageRoot = join(fixture.root, "packages");
      const path = seedableSettingsFile();
      const ledgerPath = join(packageRoot, "ledger.json");
      const makeSettings = (sealLegacyMarketplace = true) => new SettingsService({
        userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace,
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
          expect((await open(restarted)).installed("provider", entry.name)).toBeNull();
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
          expect(reopened.installed("provider", entry.name)).toBeNull();
        }
        if (boot === 1) {
          expect(reopened.lifecycle()).toContainEqual(expect.objectContaining({ state: "withheld-ambiguous", target: expect.objectContaining({ name: entry.name }) }));
          let current = { store: reopened, settings: restarted };
          if (action === "remove") {
            if (scenario === "legacy recovery key") {
              expect(reopened.installed("provider", legacy.providerId)).toBeNull();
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
            await reopened.uninstall("provider", entry.name, EMPTY_MARKETPLACE_POLICY);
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
            current = { store: afterRemoval, settings: removed };
          }
          await current.store.install(stagedProvider(), { repair: action === "reinstall" });
          expect(current.settings.get("marketplace").installedProviderPresets).toEqual([other, PROVIDER_PRESET]);
          expect(await current.settings.getSecret(key)).toBeNull();
        }
      }
      if (action === "fence") return;
      const backups = (await readdir(dirname(seedableSettingsFile()))).filter((file) => file.endsWith(".bak"));
      expect(backups.map((file) => readFileSync(join(fixture.root, file)))).toEqual([original]);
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
      userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const settings = makeSettings();
    const active = await ContentStore.open({
      root: join(fixture.root, "packages"), activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    await active.install(stagedMessaging());
    const path = seedableSettingsFile();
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
    const options = { userDataPath: fixture.root, encryption };
    const legacy = new SettingsService(options);
    const { content } = stagedMessaging();
    if (content.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
    await legacy.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await legacy.patch({ marketplace: { installedMessagingConnections: [content.connection] } });
    const providerKey = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    await legacy.setSecret(providerKey, "legacy-provider-fixture", { requireEncrypted: true });
    const server = { id: "fixture-mcp", transport: "http", url: "https://mcp.example.test/", auth: "api-key", apiKeyHeader: "X-Fixture" } as const;
    const configPath = join(fixture.root, "mcp", "servers.json");
    const mcpKey = "mcp.server.apiKey.fixture-mcp";
    await legacy.setSecret(mcpKey, "legacy-mcp-fixture", { requireEncrypted: true });
    await writeAuthorityFileAtomicAtPath(configPath, JSON.stringify({ servers: [server] }));
    const settingsPath = seedableSettingsFile();
    const original = readFileSync(settingsPath, "utf8");
    expect(JSON.parse(original).marketplace).not.toHaveProperty("contentSelections");
    expect(JSON.parse(original).marketplace).not.toHaveProperty("contentProviderKeyRevisions");
    const ledgerPath = join(fixture.root, "packages", "ledger.json");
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
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace: true } as const;
    new SettingsService(options);
    expect(JSON.parse(readFileSync(join(fixture.root, "packages", "ledger.json"), "utf8")).legacySettings).toEqual({});
    await fs.writeFile(seedableSettingsFile(), JSON.stringify({ marketplace: { installedProviderPresets: [PROVIDER_PRESET] } }));
    expect(new SettingsService(options).get("marketplace").installedProviderPresets).toEqual([]);
  });

  it.runIf(process.platform === "win32")("refuses corrupt settings recovery through a profile junction", async () => {
    await bootFixture();
    const profile = join(fixture.fixtureRoot, "profile");
    const alias = join(fixture.fixtureRoot, "profile-alias");
    await fs.mkdir(profile);
    await fs.symlink(profile, alias, "junction");
    const corrupt = "{broken";
    await fs.writeFile(seedableSettingsFile(), corrupt);
    const settings = new SettingsService({ userDataPath: alias, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await expect(settings.patch({ marketplace: { updateCheckIntervalMs: 0 } })).rejects.toThrow("directory could not be verified");
    expect(await fs.readdir(profile)).toEqual(["ave-settings.json"]);
    expect(readFileSync(seedableSettingsFile(), "utf8")).toBe(corrupt);
  });

  it.runIf(process.platform === "win32")("refuses recovery after the profile directory is replaced with the same corrupt bytes", async () => {
    await bootFixture();
    const profile = join(fixture.fixtureRoot, "profile");
    const prior = join(fixture.fixtureRoot, "prior-profile");
    await fs.mkdir(profile);
    const corrupt = "{broken";
    await fs.writeFile(seedableSettingsFile(), corrupt);
    const settings = new SettingsService({ userDataPath: profile, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await fs.rename(profile, prior);
    await fs.mkdir(profile);
    await fs.writeFile(seedableSettingsFile(), corrupt);
    await expect(settings.patch({ marketplace: { updateCheckIntervalMs: 0 } })).rejects.toThrow("directory could not be verified");
    expect(await fs.readdir(profile)).toEqual(["ave-settings.json"]);
    expect(await fs.readdir(prior)).toEqual(["ave-settings.json"]);
  });

  it.runIf(process.platform === "win32")("isolates selected provider credentials while retirement is deferred", async () => {
    await bootFixture();
    const makeSettings = () => new SettingsService({
      userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development",
    });
    const settings = makeSettings();
    const selected = await ContentStore.open({
      root: join(fixture.root, "packages"),
      activation: createContentActivation({ settingsService: settings } as IpcDeps),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const key = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    const { entry: first } = await selected.install(stagedProvider());
    await settings.setSecret(key, "fixture-prior-key");
    const { secretStore } = settings as unknown as {
      secretStore: { deleteMany(keys: readonly string[]): Promise<void> };
    };
    const cleanup = vi.spyOn(secretStore, "deleteMany");
    const moved = { ...PROVIDER_PRESET, baseUrl: "https://new-router.example.test/v1" };
    await selected.install(stagedProvider(moved, "2.0.0", "b"));
    expect(cleanup).not.toHaveBeenCalledWith([`${key}.${first.origin.installId}`]);
    cleanup.mockRestore();

    const reopened = makeSettings();
    expect(reopened.get("marketplace").installedProviderPresets).toMatchObject([moved]);
    expect(await reopened.getSecret(key)).toBeNull();
    expect(await reopened.hasStoredSecret(key)).toBe(false);
    await reopened.setSecret(key, "fixture-new-key");
    expect(await makeSettings().getSecret(key)).toBe("fixture-new-key");
    expect(readFileSync(join(fixture.root, "config", "ave-secrets.json"), "utf8")).toContain(`"${key}.${first.origin.installId}"`);
  });

  it("keeps settings admission through rollback after preset secret deletion fails", async () => {
    const service = new SettingsService({ userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    await service.installMarketplaceProviderPreset(PROVIDER_PRESET);
    const key = marketplaceProviderPresetSecretKey(PROVIDER_PRESET.providerId);
    await service.setSecret(key, "fixture-prior-key");
    const before = readFileSync(seedableSettingsFile(), "utf8");
    const snapshot = service.getAll();
    const presets = snapshot.marketplace.installedProviderPresets;
    expect(presets).toMatchObject([PROVIDER_PRESET]);
    const internals = service as unknown as {
      secretStore: { deleteMany(keys: readonly string[]): Promise<void> };
      saveSettings(settings: AppSettings): Promise<void>;
    };
    const cleanup = vi.spyOn(internals.secretStore, "deleteMany").mockRejectedValueOnce(new Error("secret-delete-failed"));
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
      // The saved settings selector publishes provider revisions (docs/architecture/architecture.md).
      // Managed readers see the committed removal until rollback commits.
      if (process.platform === "win32") expect(service.get("marketplace").installedProviderPresets).toEqual([]);
      else expect(service.getAll()).toEqual(snapshot);
      expect(readFileSync(seedableSettingsFile(), "utf8")).not.toBe(before);
    } finally {
      held.resolve();
      await failed;
    }
    expect(readFileSync(seedableSettingsFile(), "utf8")).toBe(before);
    expect(service.get("marketplace").installedProviderPresets).toEqual(presets);
    expect(cleanup).toHaveBeenCalledExactlyOnceWith([key]);
    expect(await service.getSecret(key)).toBe("fixture-prior-key");
    expect(hasMarketplaceInstallInFlight()).toBe(false);
  });

  it("refuses every public content mutator before any filesystem or activation change", async () => {
    const entry = (await fixture.store.install(staged())).entry;
    const before = readFileSync(join(fixture.root, "packages", "ledger.json"), "utf8");
    const files = await readdir(join(fixture.root, "packages"), { recursive: true });
    vi.clearAllMocks();
    setAppRelaunchRequested(true);
    const { installId } = entry.origin;
    if (!installId) throw new Error("Expected a new install identity");
    const mutators: Record<string, () => Promise<unknown>> = {
      install: () => fixture.store.install(staged()),
      uninstall: () => fixture.store.uninstall("agent-plugin", "team-kit", EMPTY_MARKETPLACE_POLICY),
      sweep: () => fixture.store.sweep(),
      approveComponents: () => fixture.store.approveComponents("team-kit", installId, []),
    };
    const reads = ["open", "list", "installed", "packageDir", "installedConsent", "load", "hasVerifiedInventory", "hasCurrentInventory", "hasRecoveryHold", "restartEndsPause", "lifecycle"];
    expect(members(ContentStore, fixture.store)).toEqual([...reads, ...Object.keys(mutators), ...STORE_INTERNALS].sort());
    for (const mutate of Object.values(mutators)) {
      await expect(mutate()).rejects.toMatchObject({ code: "relaunch-in-progress" });
      expect(readFileSync(join(fixture.root, "packages", "ledger.json"), "utf8")).toBe(before);
      expect(await readdir(join(fixture.root, "packages"), { recursive: true })).toEqual(files);
      expect(fixture.store.list()).toEqual([entry]);
    }
    expect(activation.activate).not.toHaveBeenCalled();
    expect(activation.deactivate).not.toHaveBeenCalled();
    expect(activation.approveComponents).not.toHaveBeenCalled();
  });

  it("refuses every public ledger mutator without changing memory or disk", async () => {
    const entry = (await fixture.store.install(staged())).entry;
    const path = join(fixture.root, "packages", "ledger.json");
    const ledger = await ContentLedger.open(path);
    const before = readFileSync(path, "utf8");
    setAppRelaunchRequested(true);
    const mutators: Record<string, () => Promise<unknown>> = {
      put: () => ledger.put({ ...entry, version: "2.0.0" }),
      remove: () => ledger.remove(entry.kind, entry.name),
    };
    expect(members(ContentLedger, ledger)).toEqual(["open", "get", "list", "hasPendingInstall", "shared", "current", "settingsSnapshot", "assertSourceUsable", "lifecycle", "states", "leftovers", "restartEndsPause", "removeLeftover", "collectLeftover", "selectionDurable", "stageSettingsRevision", "settingsPredecessor", "discardRefusedRevision", "recoverPendingInstall", "collectRetiredPayload", "discardInstallCandidate", "sweepRetired", ...Object.keys(mutators), ...LEDGER_INTERNALS].sort());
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
    const pending = fixture.store.install(staged());
    const failed = expect(pending).rejects.toThrow("activation-failed");
    try {
      expect(hasMarketplaceInstallInFlight()).toBe(true);
      await started;
      expect(hasMarketplaceInstallInFlight()).toBe(true);
    } finally {
      release();
      await failed;
    }
    expect(fixture.store.list()).toEqual([]);
    expect(hasMarketplaceInstallInFlight()).toBe(false);
  });

  it.runIf(process.platform === "win32")("refuses a queued install when home permissions drift before the payload phase", async () => {
    await bootFixture();
    const pending = fixture.store.install(staged());
    restamp();
    await expect(pending).rejects.toMatchObject({ reason: "permissions" });
    expect(existsSync(join(fixture.root, "packages"))).toBe(false);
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
      await expect(fixture.store.install(payload)).rejects.toMatchObject({ reason: "permissions" });
      expect(existsSync(join(fixture.root, "packages", "ledger.json"))).toBe(false);
      expect(fixture.store.list()).toEqual([]);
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
      await expect(fixture.store.install(staged())).rejects.toMatchObject({ reason: "permissions" });
      expect(activation.activate).toHaveBeenCalledOnce();
      expect(fixture.store.list()).toEqual([]);
    } finally {
      save.mockRestore();
    }
  });
});
