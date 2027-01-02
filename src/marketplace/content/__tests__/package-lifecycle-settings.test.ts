import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { stagedMessaging } from "../../../__tests__/support/mutation-admission-fixture.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { SettingsService } from "../../../data/settings-store.js";
import { createContentActivation } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { contentLedgerOrigins } from "../ledger.js";
import { ContentStore } from "../store.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

it.skipIf(process.platform === "win32")("upgrades legacy settings activation and uses the committed selector for later generations", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-package-settings-"));
  vi.stubEnv("AVE_HOME", root);
  try {
    const packages = join(root, "packages");
    const ledgerPath = join(packages, "ledger.json");
    const options = { userDataPath: root, encryption: unavailableSecretEncryption, secretPolicy: "development" as const };
    const legacy = new SettingsService(options);
    const first = await ContentStore.open({
      root: packages, activation: createContentActivation({ settingsService: legacy } as IpcDeps),
    });
    const incumbent = (await first.install(stagedMessaging())).entry;
    const open = async () => {
      const settings = new SettingsService({ ...options, sealLegacyMarketplace: true });
      const selections = () => settings.getSavedMarketplaceContentSelection();
      const store = await ContentStore.open({
        root: packages, settingsSelections: selections,
        activation: createContentActivation({ settingsService: settings } as IpcDeps),
      });
      return { settings, store, selections };
    };
    const { settings, store, selections } = await open();
    expect(store.list()).toEqual([incumbent]);
    expect(settings.getSaved("marketplace").installedMessagingConnections[0]?.label).toBe("Fixture 1.0.0");
    const { entry } = await store.install(stagedMessaging("2.0.0", "b"));
    const settingsJson = JSON.parse(readFileSync(seedableSettingsFile(), "utf8"));
    expect(settingsJson.marketplace.contentSelections["messaging-connection:fixture-chat"]).toBe(entry.origin.installId);
    expect(store.list()).toEqual([entry]);
    expect((await open()).store.list()).toEqual([entry]);
    expect((await contentLedgerOrigins(ledgerPath, selections)())[0]?.commit).toBe(entry.origin.commit);
    await store.uninstall(entry.kind, entry.name, EMPTY_MARKETPLACE_POLICY);
    expect(store.list()).toEqual([]);
    expect((await open()).settings.get("marketplace").installedMessagingConnections).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  }
});
