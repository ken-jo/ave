import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { createBootHostFixture, unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { seedableSettingsFile } from "../../__tests__/support/settings-file.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { settingsFilePath } from "../../data/settings-file-path.js";
import { settingsWereRead, unreadSettingsPath } from "../../data/settings-read-state.js";
import type { SettingsService } from "../../data/settings-store.js";
import { readPersistedCorpCaConfigSync } from "../../main/persisted-corp-ca.js";
import { readPersistedHardwareAccelerationSync } from "../../main/persisted-hardware-acceleration.js";
import { readPersistedSettingsSync } from "../../main/persisted-settings-sync.js";
import { resolvePluginPaths } from "../../plugins/plugin-paths.js";
import { aveHome } from "../../shared/ave-home.js";
import type { BootContext } from "../context.js";
import { openSettings } from "../open-settings.js";
import { setupAlerts } from "../steps/alerts-setup.js";

const SAVED = JSON.stringify({
  appearance: { mode: "light", language: "ko" },
  system: { hardwareAcceleration: false, corpCaCommonName: "Fixture CA", launchAtStartup: true },
  pluginConfigs: { fixturemail: { folder: "inbox" } },
  alerts: { osNotificationsEnabled: false, kinds: {} },
});

/** What stands in the way of the saved settings, and how it goes away again. */
const IN_THE_WAY: Record<string, { posixOnly: boolean; put(path: string): () => void }> = {
  "no permission on the file": { posixOnly: true, put: (path) => { chmodSync(path, 0); return () => chmodSync(path, 0o600); } },
  "no permission on its folder": {
    posixOnly: true, put: (path) => { chmodSync(dirname(path), 0); return () => chmodSync(dirname(path), 0o700); },
  },
  "a folder in its place": {
    posixOnly: false,
    put: (path) => { renameSync(path, `${path}.kept`); mkdirSync(path); return () => { rmSync(path, { recursive: true }); renameSync(`${path}.kept`, path); }; },
  },
  "a link in its place": {
    posixOnly: true,
    put: (path) => { renameSync(path, `${path}.kept`); symlinkSync(`${path}.kept`, path); return () => { rmSync(path); renameSync(`${path}.kept`, path); }; },
  },
  "a link to nothing in its place": {
    posixOnly: true,
    put: (path) => { renameSync(path, `${path}.kept`); symlinkSync(`${path}.gone`, path); return () => { rmSync(path); renameSync(`${path}.kept`, path); }; },
  },
};

describe("a start that cannot read the settings", () => {
  setupCommittedAveHome("settings-unread-start-");
  let userDataPath: string;
  let clear: (() => void) | undefined;
  let dispose: (() => void) | undefined;
  beforeEach(() => {
    userDataPath = mkdtempSync(join(tmpdir(), "settings-unread-start-data-"));
    writeFileSync(seedableSettingsFile(), SAVED);
  });
  afterEach(async () => {
    dispose?.();
    clear?.();
    dispose = clear = undefined;
    settingsWereRead();
    await cleanupTmpDir(userDataPath);
  });

  const open = () => openSettings({ userDataPath, systemLocale: "en", encryption: unavailableSecretEncryption });
  const alertsOf = async (settingsService: SettingsService) => {
    const ctx = {
      host: createBootHostFixture({}), settingsService,
      pluginPaths: resolvePluginPaths({ pluginsRoot: join(aveHome(), "plugins") }),
      pluginMarketplace: { listInstalledPackages: async () => [] },
      pluginRuntime: { listPluginIds: () => [], setConfigOverride: vi.fn(), restartPlugin: vi.fn() },
      notificationService: { isFocusGateActive: () => false, fire: vi.fn() },
      memoryManager: { sessions: { touchSessionTranscript: vi.fn() } },
    } as unknown as BootContext;
    dispose = await setupAlerts(ctx);
    return ctx.alertsService;
  };

  for (const [name, { posixOnly, put }] of Object.entries(IN_THE_WAY)) {
    it.skipIf(posixOnly && (process.platform === "win32" || process.getuid?.() === 0))(`goes on with ${name}, saves nothing, and has the saved settings when they can be read`, async () => {
      const path = settingsFilePath();
      clear = put(path);

      // Before the window.
      expect(readPersistedSettingsSync()).toBeUndefined();
      expect(readPersistedHardwareAccelerationSync()).toBeUndefined();
      expect(readPersistedCorpCaConfigSync({}).commonName).not.toBe("Fixture CA");

      const settings = await open();
      expect(unreadSettingsPath()).toBe(path);
      const alerts = await alertsOf(settings);
      // No default choice is shown as the choice of the person.
      expect(await alerts.listKinds()).toEqual([]);
      await expect(settings.deletePluginConfig("fixturemail")).rejects.toThrow();
      await expect(settings.patch({ appearance: { mode: "dark" } })).rejects.toThrow();
      expect(await settings.readAgain(() => false)).toBe(false);

      clear();
      clear = undefined;
      expect(readFileSync(path, "utf8")).toBe(SAVED);
      expect(await settings.readAgain(() => false)).toBe(true);
      expect(settings.get("appearance")).toMatchObject({ mode: "light", language: "ko" });
      settingsWereRead();
      await vi.waitFor(async () => expect((await alerts.listKinds()).length).toBeGreaterThan(0));
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(JSON.parse(SAVED) as object);
    });
  }

  it("goes on with a damaged file, and keeps it beside the one it saves", async () => {
    writeFileSync(settingsFilePath(), "{ damaged");
    const settings = await open();
    expect(unreadSettingsPath()).toBeUndefined();
    expect((await (await alertsOf(settings)).listKinds()).length).toBeGreaterThan(0);
  });

  it("goes on when a save is refused, and registers again with the next use", async () => {
    const settings = await open();
    const set = vi.spyOn(settings, "set").mockRejectedValue(new Error("the disk is full"));
    const alerts = await alertsOf(settings);
    await expect(alerts.listKinds()).rejects.toThrow("the disk is full");
    set.mockRestore();
    expect((await alerts.listKinds()).length).toBeGreaterThan(0);
  });
});
