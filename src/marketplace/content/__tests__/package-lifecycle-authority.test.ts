import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { SettingsService, settingsFilePath } from "../../../data/settings-store.js";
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
    expect.soft(store.lifecycle()).toContainEqual({ state: "withheld-ambiguous", target: { kind: "agent-plugin", name: "old-package", canRepair: false }, retained: [] });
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
