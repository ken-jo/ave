import { contentInstallRecords } from "../../app/ports.js";
import { ipc, rendererEvents } from "../../../__tests__/support/mutation-admission-mocks.js";
import { PROVIDER_PRESET, reopenRecovery, recoveryRuntime, retainProvider, stagedProvider, registerSupplementalMutationAdmissionFixture } from "../../../__tests__/support/mutation-admission-fixture.js";
import { registerSupplementalRecoveryTests } from "../../../__tests__/support/mutation-admission-recovery-supplemental.js";
import { readdir } from "node:fs/promises";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createElement } from "react";
import * as homeTrust from "../../../shared/ave-home-trust.js";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService } from "../../../data/settings-store.js";
import * as settingsNormalization from "../../../data/settings-normalization.js";
import { LlmProviderSettingsError } from "../../../shared/custom-provider.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as homeAuthority from "../../../shared/ave-home-authority.js";
import * as windowsPathFacts from "../../../shared/windows-path-facts.js";
import { loadInstalledContent, registerMarketplaceContentHandlers } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { buildInstalledContentApiSurface } from "../../../preload/installed-content-api-surface.js";
import { ensureInstalledContent, resetInstalledContentForTests, useInstalledContent } from "../../../ui/renderer/installed-content.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { wirePackageGenerations } from "../../../__tests__/support/package-generations.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

const { ContentStore } = storeModule;

function RecoveryPackages() {
  return createElement("output", null, JSON.stringify(useInstalledContent().marketplaceRecoveryPackages));
}

describe("installed content mutation admission", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();
  const { activation, bootStore: bootFixture, restamp } = fixture;
  registerSupplementalRecoveryTests(fixture);

  describe("retained retired content", () => {
    withSourceHostResources();

    it.each(["theme", "language"] as const)("publishes a valid global notice through preload for unrecorded %s content", async (kind) => {
      if (process.platform === "win32") await bootFixture();
      else vi.stubEnv("AVE_HOME", fixture.root);
      try {
        const packages = join(fixture.root, "packages");
        const payload = join(packages, kind, "fixture", "1.0.0", `${kind}.json`);
        await fs.mkdir(join(payload, ".."), { recursive: true });
        await fs.writeFile(payload, "{}");
        const { view } = await reopenRecovery({ userDataPath: fixture.root, encryption: unavailableSecretEncryption }, packages);
        expect(view.marketplaceRecoveryPackages).toEqual([]);
        expect(view.marketplaceRepairPackages).toBeUndefined();
        expect(readFileSync(payload, "utf8")).toBe("{}");
      } finally {
        if (process.platform !== "win32") vi.unstubAllEnvs();
      }
    });
  });


  it.runIf(process.platform === "win32").each(["committed", "refused"] as const)(
    "refreshes an open renderer after an ordinary settings save discovers a recovery key (%s)", async (outcome) => {
    // Resolve the server entry directly because the test config aliases the client package.
    const { renderToString } = createRequire(import.meta.url)("react-dom/server") as typeof import("react-dom/server");
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    const seeded = new SettingsService(options);
    await seeded.patch({});
    const path = seedableSettingsFile();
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
      pluginBundleLifecycle: wirePackageGenerations() } as unknown as IpcDeps;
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
        const replace = homeAuthority.replaceAveHomeAuthorityFileIfAsync;
        const publication = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIfAsync").mockImplementation((...args) => {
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

  it.runIf(process.platform === "win32")("discovers late payload and expands the keyed marker on the same settings instance", async () => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const ledger = join(packages, "ledger.json");
    const path = seedableSettingsFile();
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    const { settings, view } = await reopenRecovery(options, packages, false);
    expect(view.marketplaceRecoveryPackages).toBeUndefined();
    await settings.patch({ features: { onboardingCompleted: false } });
    const original = readFileSync(path);
    const saves = [
      { name: "Invalid Name", marker: undefined, notice: [] },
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
    const backups = (await readdir(dirname(seedableSettingsFile()))).filter((name) => name.endsWith(".bak"));
    expect(backups.map((name) => readFileSync(join(dirname(seedableSettingsFile()), name)))).toEqual([original]);
    const restarted = await reopenRecovery(options, packages);
    expect(restarted.view.marketplaceRecoveryPackages).toEqual(saves[2].notice);
  });

  it.runIf(process.platform === "win32")("requires host preparation for held repair even if another settings save promotes the key", async () => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    await new SettingsService(options).patch({});
    const name = PROVIDER_PRESET.providerId;
    await retainProvider(packages, name);
    const { settings } = await reopenRecovery(options, packages);
    await settings.patch({});
    expect(settings.getSavedMarketplaceContentSelection().status).toBe("unavailable");
    await fs.rename(join(packages, "provider", name), join(fixture.root, "retained-evidence"));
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
    const packages = join(fixture.root, "packages");
    const path = seedableSettingsFile();
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    await new SettingsService(options).patch({});
    const name = PROVIDER_PRESET.providerId;
    await retainProvider(packages, name);
    const { settings } = await reopenRecovery(options, packages);
    await settings.patch({});
    await fs.rename(join(packages, "provider", name), join(fixture.root, "retained-evidence"));
    const replace = homeAuthority.replaceAveHomeAuthorityFileIfAsync;
    const write = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIfAsync").mockImplementationOnce((...args) => {
      expect(args[0]).toBe(path);
      const publish = args[5];
      if (!publish) throw new Error("Expected guarded settings publication");
      args[5] = () => {
        homeAuthority.writeAveHomeAuthorityFile(join(packages, "ledger.json"), JSON.stringify({ version: 1, packages: [] }));
        publish();
      };
      return replace(...args);
    });
    try {
      await settings.patch({ features: { onboardingCompleted: true } });
      expect(settings.getSavedMarketplaceContentSelection()).toMatchObject({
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
    const packages = join(fixture.root, "packages");
    const path = seedableSettingsFile();
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    const saved = await new SettingsService(options).patch({ features: { onboardingCompleted: false } });
    const original = Buffer.from(JSON.stringify({ ...saved, marketplace: {
      ...saved.marketplace, contentSelections: { "messaging-connection:fixture-chat": randomUUID(), "provider:discarded": "invalid" },
    } }));
    await fs.writeFile(path, original);
    await retainProvider(packages, PROVIDER_PRESET.providerId);
    const write = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIfAsync");
    const keys = ["messaging-connection:fixture-chat", "provider:fixture-router"];
    try {
      const held = await reopenRecovery(options, packages);
      expect(held.view.marketplaceRecoveryPackages?.toSorted()).toEqual(keys);
      expect(ledgerModule.updateRecoveryIdentities(join(packages, "ledger.json"))).toEqual(new Set(keys));
      expect(write.mock.calls.some(([destination]) => destination === path)).toBe(false);
      expect(readFileSync(path)).toEqual(original);
      await fs.rename(join(packages, "provider", PROVIDER_PRESET.providerId), join(fixture.root, "boot-evidence"));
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
    const packages = join(fixture.root, "packages");
    const path = seedableSettingsFile();
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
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
      expect(hold.mock.calls.filter(([dir]) => dir === fixture.root)).toEqual([]);
      expect((await readdir(dirname(seedableSettingsFile()))).filter((name) => name.endsWith(".bak"))).toEqual([]);
    } finally {
      hold.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each(["empty", "junction", "UUID install"] as const)(
    "distinguishes retained inventory from recovery identities in an %s package directory",
    async (layout) => {
      await bootFixture();
      const packages = join(fixture.root, "packages");
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
      await new SettingsService(options).patch({});
      const kind = join(packages, "provider");
      const dir = join(kind, PROVIDER_PRESET.providerId);
      await fs.mkdir(kind, { recursive: true });
      if (layout === "empty") await fs.mkdir(dir);
      else if (layout === "UUID install") await fs.mkdir(join(dir, ".installs", randomUUID()), { recursive: true });
      else {
        const target = join(fixture.root, "linked-evidence");
        await fs.mkdir(join(target, "1.0.0"), { recursive: true });
        await fs.symlink(target, dir, "junction");
      }
      const keys = layout === "UUID install" ? ["provider:fixture-router"] : [];
      const first = await reopenRecovery(options, packages);
      // An empty folder holds too, so the person can remove it by name.
      const listed = layout === "junction" ? [] : ["provider:fixture-router"];
      expect(first.view.marketplaceRecoveryPackages).toEqual(listed);
      expect(contentInstallRecords(first.content)).toHaveLength(listed.length);
      expect(ledgerModule.absentLedgerInventory(join(packages, "ledger.json"))).toBe(true);
      await first.settings.patch({});
      expect(JSON.parse(readFileSync(seedableSettingsFile(), "utf8")).marketplaceContentRecoveryRequired)
        .toEqual(keys.length ? { "provider:fixture-router": null } : undefined);
      await fs.rename(dir, join(fixture.root, "moved-evidence"));
      const next = await reopenRecovery(options, packages);
      expect(next.view.marketplaceRecoveryPackages).toEqual(keys.length ? keys : undefined);
      expect(next.settings.getSavedMarketplaceContentSelection().status).toBe("verified");
      expect(existsSync(join(packages, "ledger.json"))).toBe(keys.length === 0);
    },
  );

  it.runIf(process.platform === "win32").each([
    ["review13c P1", "corrupt"],
    ["review13c P2", "appeared"],
  ] as const)("%s keeps a directory-only recovery identity through a boot-only restart with %s settings", async (_review, source) => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const path = seedableSettingsFile();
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
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    try {
      const first = await reopenRecovery(options, packages);
      expect(first.view.marketplaceRecoveryPackages).toEqual([key]);
      if (source === "appeared") {
        expect(bootWrite).toHaveBeenCalledWith(fixture.root);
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
      await fs.rename(payload, join(fixture.root, "retained-evidence"));
      const restarted = await reopenRecovery(options, packages);
      expect(restarted.view.marketplaceRecoveryPackages).toEqual([key]);
      expect(commit).toHaveBeenCalledTimes(source === "appeared" ? 1 : 0);
      expect(readFileSync(path)).toEqual(original);
      expect(homeTrust.readAveHomeInputSync(join(packages, "recovery-identities.json"), { requireRegularFile: true }))
        .toMatchObject({ status: "trusted", bytes: Buffer.from(JSON.stringify({ version: 1, keys: [key] })) });
      expect(contentInstallRecords(restarted.content)).toEqual([
        {
          kind: "provider", name: PROVIDER_PRESET.providerId, sourceId: null, originCommit: null,
          version: null, held: true, ...(source === "appeared" ? { repairAllowed: true } : { installsPaused: true }),
        },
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
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const path = seedableSettingsFile();
    const provider = stagedProvider();
    const target = `provider:${provider.plan.name}`;
    const unrelated = "messaging-connection:unrelated";
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    await fs.writeFile(path, JSON.stringify({
      appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
      features: { onboardingCompleted: true, pluginWorkerConfinement: false },
    }));
    const original = readFileSync(path);
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [target, unrelated] })?.size).toBe(2);
    const before = await reopenRecovery(options, packages);
    const consent = vi.fn((fingerprint) => expect(fingerprint).toEqual(storeModule.stagedConsent(provider)));
    const mutate = (boot: typeof before) => operation === "remove"
      ? boot.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY)
      : boot.content.install(provider, { switchSource: true, repair: true, assertConsent: consent });
    const replace = homeAuthority.replaceAveHomeAuthorityFileIfAsync;
    const failure = new Error("Injected commit interruption");
    const publication = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIfAsync").mockImplementation(async (...args) => {
      if (args[0] !== path || phase === "after settings commit") return replace(...args);
      if (phase === "after rename") {
        expect(await replace(...args)).toBe(true);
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
      expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([unrelated, target]);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8")).settingsRepairs).toHaveProperty([target]);
    } finally {
      publication.mockRestore();
    }
    let next = await reopenRecovery(options, packages);
    if (phase === "before settings commit") {
      expect(next.content.list()).toEqual([]);
      expect(next.view.marketplaceRecoveryPackages?.toSorted()).toEqual([unrelated, target]);
      await mutate(next);
      next = await reopenRecovery(options, packages);
    } else expect(next.view.marketplaceRecoveryPackages).toEqual([unrelated]);
    expect(next.content.list().map(({ name }) => name)).toEqual(operation === "remove" ? [] : [provider.plan.name]);
    expect(next.settings.getSaved("features")?.onboardingCompleted).toBe(true);
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).not.toHaveProperty("settingsRepairs");
    expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([unrelated, target]);
    if (phase === "after settings commit") {
      const clear = vi.fn(() => { throw failure; });
      const replaceSync = homeAuthority.replaceAveHomeAuthorityFileIf;
      const failedClear = vi.spyOn(homeAuthority, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) =>
        args[0] === recordPath ? clear() : replaceSync(...args));
      try {
        const retry = await reopenRecovery(options, packages);
        expect(retry.content.list()).toEqual(next.content.list());
        expect(clear).toHaveBeenCalledOnce();
        expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([unrelated, target]);
      } finally {
        failedClear.mockRestore();
      }
    }
    const cleared = await reopenRecovery(options, packages);
    expect(cleared.content.list()).toEqual(next.content.list());
    expect(cleared.view.marketplaceRecoveryPackages).toEqual([unrelated]);
    expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([unrelated]);
  });

  it.runIf(process.platform === "win32")("retains untrusted recovery bytes and refuses repair until protected storage is restored", async () => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const recordPath = join(packages, "recovery-identities.json");
    const provider = stagedProvider();
    const key = `provider:${provider.plan.name}`;
    expect(ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] })?.has(key)).toBe(true);
    const original = readFileSync(recordPath);
    const changed = Buffer.from('{"version":1,"keys":[]}');
    await fs.writeFile(recordPath, changed);
    await retainProvider(packages, provider.plan.name);
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
    const first = await reopenRecovery(options, packages);
    // Opening settings starts a save. A restart leaves none running.
    await first.settings.patch({});
    expect(first.view.marketplaceRecoveryPackages).toEqual([key]);
    expect(homeTrust.readAveHomeInputSync(recordPath, { requireRegularFile: true }).status).toBe("untrusted");
    const retained = join(fixture.root, "retained-evidence");
    await fs.rename(join(packages, "provider", provider.plan.name), retained);
    await expect(first.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
    expect(readFileSync(recordPath)).toEqual(changed);
    await fs.writeFile(recordPath, original);
    const next = await reopenRecovery(options, packages);
    expect(next.view.marketplaceRecoveryPackages).toEqual([key]);
    await next.content.uninstall("provider", provider.plan.name, EMPTY_MARKETPLACE_POLICY);
    expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([key]);
    const settled = await reopenRecovery(options, packages);
    expect(settled.view.marketplaceRecoveryPackages).toBeUndefined();
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).not.toHaveProperty("settingsRepairs");
    const cleared = await reopenRecovery(options, packages);
    expect(cleared.content.list()).toEqual([]);
    expect(JSON.parse(readFileSync(recordPath, "utf8")).keys).toEqual([]);
    expect(readFileSync(join(retained, "1.0.0", "provider.json"), "utf8")).toBe("retained evidence");
  });

  it.runIf(process.platform === "win32").each(["root drift", "empty file", "reparse point"] as const)(
    "refuses recovery record publication on %s", async (condition) => {
      await bootFixture();
      const packages = join(fixture.root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const target = join(fixture.root, "record-evidence");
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
    const packages = join(fixture.root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const path = seedableSettingsFile();
    const provider = stagedProvider();
    const key = `provider:${provider.plan.name}`;
    if (bytes === null) {
      await fs.mkdir(path);
      await fs.writeFile(join(path, "evidence"), "unreadable settings path");
    } else await fs.writeFile(path, bytes);
    await retainProvider(packages, provider.plan.name);
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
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
    await fs.rename(join(packages, "provider", provider.plan.name), join(fixture.root, "retained-evidence"));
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
      const packages = join(fixture.root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const path = seedableSettingsFile();
      const provider = stagedProvider();
      const key = `provider:${provider.plan.name}`;
      const raw = Buffer.from('{"features":{"onboardingCompleted":true,"pluginWorkerConfinement":false}}');
      await fs.writeFile(path, raw);
      ledgerModule.updateRecoveryIdentities(ledgerPath, { add: [key] });
      const record = readFileSync(recordPath);
      const normalization = vi.spyOn(settingsNormalization, "normalizeAppearance").mockImplementationOnce(() => {
        throw new Error("Late settings normalization failed");
      });
      const boot = await reopenRecovery({ userDataPath: fixture.root, encryption: unavailableSecretEncryption }, packages)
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
      const packages = join(fixture.root, "packages");
      const ledgerPath = join(packages, "ledger.json");
      const recordPath = join(packages, "recovery-identities.json");
      const path = seedableSettingsFile();
      const provider = stagedProvider();
      const key = `provider:${provider.plan.name}`;
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption };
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

});
