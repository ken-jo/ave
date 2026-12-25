import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { stagedMessaging } from "../../../__tests__/support/mutation-admission-fixture.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { SettingsService, settingsFilePath } from "../../../data/settings-store.js";
import { createContentActivation } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import * as settingsFiles from "../../../shared/ave-home-authority.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { ContentStore } from "../store.js";

withSourceHostResources();

it("holds an unknown passive inventory when its ledger has disappeared", async () => {
  const { unlink } = await import("node:fs/promises");
  const { stageLocalAgentPlugin } = await import("../store.js");
  const root = await mkdtemp(join(tmpdir(), "review-lost-ledger-"));
  vi.stubEnv("AVE_HOME", root);
  const activation = {
    activate: async () => ({ retired: Promise.resolve() }),
    deactivate: async () => undefined,
    approveComponents: async () => undefined,
  };
  const stage = (name: string) => stageLocalAgentPlugin([
    { path: "plugin.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name, version: "1.0.0", description: "Fixture" })) },
  ]);
  const packages = join(root, "packages");
  const ledgerPath = join(packages, "ledger.json");
  try {
    const initial = await ContentStore.open({ root: packages, activation });
    const { entry } = await initial.install(stage("old-package"));
    const previous = initial.packageDir(entry);
    expect(existsSync(previous)).toBe(true);
    await unlink(ledgerPath);
    const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace: true });
    const options = { root: packages, activation, settingsSelections: () => settings.getSavedMarketplaceContentSelection(), sharedAuthority: settings };
    const store = await ContentStore.open(options);
    const ledgerRecreatedAtSettingsBoot = existsSync(ledgerPath);
    const bootSweep = await store.sweep();
    expect.soft(ledgerRecreatedAtSettingsBoot).toBe(false);
    expect.soft(bootSweep).toEqual([]);
    expect.soft(store.lifecycle()).toContainEqual({ state: "withheld-ambiguous", target: { kind: "agent-plugin", name: "old-package", canRepair: false, canRemove: true }, retained: [] });
    expect.soft(existsSync(previous)).toBe(true);
    expect.soft(store.hasRecoveryHold()).toBe(true);
    const updated = await store.install(stage("new-package")).then(() => "committed", () => "refused");
    expect.soft(updated).toBe("refused");
    const swept = await (await ContentStore.open(options)).sweep();
    expect.soft(swept).toEqual([]);
    expect.soft(existsSync(previous)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  }
});

it("keeps proved absence after refusing the first settings selection and permits ordinary retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-lifecycle-"));
  vi.stubEnv("AVE_HOME", root);
  const open = async () => {
    const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace: true });
    const store = await ContentStore.open({
      root: join(root, "packages"),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
      sharedAuthority: settings,
      activation: createContentActivation({ settingsService: settings } as IpcDeps),
    });
    return { settings, store };
  };
  try {
    const { settings, store } = await open();
    const settingsPath = settingsFilePath(root);
    expect(existsSync(settingsPath)).toBe(false);
    const replace = settingsFiles.replaceAveHomeAuthorityFileIf;
    const writer = vi.spyOn(settingsFiles, "replaceAveHomeAuthorityFileIf").mockImplementation((...args) => {
      if (args[0] === settingsPath) {
        expect(store.lifecycle()).toMatchObject([{ state: "removed" }]);
        throw new Error("injected selector refusal");
      }
      return replace(...args);
    });
    try {
      await expect(store.install(stagedMessaging())).rejects.toThrow("injected selector refusal");
    } finally {
      writer.mockRestore();
    }
    expect(existsSync(settingsPath)).toBe(false);
    const ledger = JSON.parse(readFileSync(join(root, "packages", "ledger.json"), "utf8"));
    expect(ledger.packages).toEqual([]);
    expect(ledger.settingsRevisions).toBeUndefined();
    expect(settings.getSaved("marketplace").installedMessagingConnections).toEqual([]);
    const reopened = await open();
    expect.soft(store.lifecycle().map(({ state }) => state)).not.toContain("withheld-ambiguous");
    expect.soft(reopened.store.lifecycle().map(({ state }) => state)).not.toContain("withheld-ambiguous");
    await expect.soft(reopened.store.install(stagedMessaging())).resolves.toHaveProperty("entry");
  } finally {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  }
});
it("withholds repair controls when the purported repair source cannot supply proof", async () => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { contentInstallRecords } = await import("../../app/ports.js");
  const { EMPTY_MARKETPLACE_POLICY } = await import("../../sources/policy.js");
  const root = await mkdtemp(join(tmpdir(), "review-repair-proof-"));
  vi.stubEnv("AVE_HOME", root);
  try {
    const settingsPath = settingsFilePath(root);
    const { dirname } = await import("node:path");
    const packages = join(root, "packages");
    await mkdir(dirname(settingsPath), { recursive: true });
    await mkdir(packages, { recursive: true });
    await writeFile(settingsPath, JSON.stringify({ marketplace: [] }));
    await writeFile(join(packages, "ledger.json"), JSON.stringify({ version: 1, packages: [] }));
    await writeFile(join(packages, "recovery-identities.json"), JSON.stringify({ version: 1, keys: ["messaging-connection:fixture-chat"] }));
    const settings = new SettingsService({ userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development", sealLegacyMarketplace: true });
    const store = await ContentStore.open({
      root: packages, settingsSelections: () => settings.getSavedMarketplaceContentSelection(), sharedAuthority: settings,
      activation: createContentActivation({ settingsService: settings } as IpcDeps),
    });
    const [row] = contentInstallRecords(store);
    expect.soft(row?.repairAllowed).not.toBe(true);
    await expect(store.install(stagedMessaging(), { repair: true })).rejects.toThrow(/recovery requires an admitted repair|Marketplace content recovery required/);
    await expect(store.uninstall("messaging-connection", "fixture-chat", EMPTY_MARKETPLACE_POLICY)).rejects.toThrow(/Content recovery prevents removal|Marketplace content recovery required/);
    expect(readFileSync(settingsPath, "utf8")).toBe(JSON.stringify({ marketplace: [] }));
  } finally {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  }
});

it("names the pause as the reason, except for a held name that can be repaired or removed first", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-paused-install-"));
  vi.stubEnv("AVE_HOME", root);
  try {
    const key = "messaging-connection:held-chat";
    const store = await ContentStore.open({
      root: join(root, "packages"),
      settingsSelections: () => ({ status: "unavailable", repair: new Map([[key, null]]), repairProof: (asked) => asked === key ? "proof" : undefined }),
      activation: createContentActivation({ settingsService: {} } as IpcDeps),
    });
    expect(store.hasRecoveryHold()).toBe(true);
    const refusal = (name: string) => store.install(stagedMessaging("1.0.0", "a", name)).then(() => undefined, (error: unknown) => error);
    expect(await refusal("other-chat")).toMatchObject({ code: "PACKAGE_ID_CONFLICT", detail: { reason: "installs-paused" } });
    expect(await refusal("held-chat")).toMatchObject({ code: "PACKAGE_ID_CONFLICT", detail: undefined });
  } finally {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  }
});
