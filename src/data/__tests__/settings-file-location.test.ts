import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { writeSettingsFile } from "../../__tests__/support/settings-file.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { aveHome, aveHomeConfigurationDirectory, isAveHomeConfigurationRefused, setAveHomeConfigurationRefusedAtBoot } from "../../shared/ave-home.js";
import { secretsFilePath, settingsFilePath } from "../settings-file-path.js";
import { SettingsService } from "../settings-store.js";

const encryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "external_key" as const,
  encryptStringAsync: async (value: string) => Buffer.from(value).reverse(),
  decryptStringAsync: async (value: Buffer) => ({ shouldReEncrypt: false, result: Buffer.from(value).reverse().toString() }),
};

describe("the place of the settings file", () => {
  setupCommittedAveHome("settings-file-location-");
  let userDataPath: string;
  beforeEach(() => { userDataPath = mkdtempSync(join(tmpdir(), "settings-file-app-data-")); });
  afterEach(() => cleanupTmpDir(userDataPath));
  const open = () => new SettingsService({ userDataPath, encryption });

  it("is beside the permission settings of a committed home, and leaves that file alone", async () => {
    expect(dirname(settingsFilePath())).toBe(aveHomeConfigurationDirectory());
    const permissions = join(aveHomeConfigurationDirectory(), "settings.json");
    const before = readFileSync(permissions, "utf8");
    await open().patch({ system: { closeBehavior: "quit", launchMinimized: true } });
    expect(open().get("system").launchMinimized).toBe(true);
    expect(readFileSync(permissions, "utf8")).toBe(before);
    if (process.platform !== "win32") expect(statSync(settingsFilePath()).mode & 0o777).toBe(0o600);
  });

  it("keeps keys in the app data folder and out of the settings file", async () => {
    const settings = open();
    await settings.setSecret("llm.apiKey.openai", "fixture-key-value");
    await settings.patch({ system: { closeBehavior: "quit", launchMinimized: true } });
    expect(readFileSync(settingsFilePath(), "utf8")).not.toContain("fixture-key-value");
    expect(existsSync(secretsFilePath(userDataPath))).toBe(true);
    expect(await open().getSecret("llm.apiKey.openai")).toBe("fixture-key-value");
  });

  it("neither reads nor changes a settings file in the app data folder", async () => {
    const earlier = join(userDataPath, "ave-settings.json");
    const text = JSON.stringify({ system: { launchMinimized: true } });
    writeFileSync(earlier, text);
    const settings = open();
    expect(settings.get("system").launchMinimized).not.toBe(true);
    await settings.patch({ appearance: { language: "ko" } });
    expect(readFileSync(earlier, "utf8")).toBe(text);
  });

  it("starts with defaults when there is no file", () => {
    const settings = open();
    expect(() => settings.assertRead()).not.toThrow();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["the file", "its folder"])("writes nothing over settings while %s cannot be read", async (closed) => {
    writeSettingsFile({ system: { launchMinimized: true } });
    const before = readFileSync(settingsFilePath(), "utf8");
    const target = closed === "the file" ? settingsFilePath() : dirname(settingsFilePath());
    const mode = statSync(target).mode;
    chmodSync(target, 0);
    try {
      const settings = open();
      expect(() => settings.assertRead()).toThrow(/EACCES/);
      await expect(settings.patch({ system: { closeBehavior: "quit", launchMinimized: false } })).rejects.toThrow();
    } finally { chmodSync(target, mode); }
    expect(readFileSync(settingsFilePath(), "utf8")).toBe(before);
  });

  it.each(["permissions", "recovery"] as const)("loads the saved settings of a home refused for %s instead of defaults", (reason) => {
    writeSettingsFile({ system: { launchMinimized: true } });
    setAveHomeConfigurationRefusedAtBoot(aveHome(), reason);
    expect(isAveHomeConfigurationRefused(aveHome())).toBe(true);
    expect(open().get("system").launchMinimized).toBe(true);
  });
});
