import { existsSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { _resetAveHomePrivacyForTest, AveHomeConfigurationRefusedWriteError, setAveHomeConfigurationRefusedAtBoot } from "../../shared/ave-home.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../../shared/ave-home-trust.js";
import { MemoryManager } from "../memory-manager.js";

registerConfigurationOwner();

it.each(["darwin", "linux"] as const)("propagates refused-home default creation on %s", async (platform) => {
  const home = mkdtempSync(join(tmpdir(), "memory-refused-"));
  const actualPlatform = process.platform;
  const defaultPrompt = join(home, "user-preferences.md");
  try {
    writeFileSync(join(home, "AGENTS.md"), "# Existing local instructions");
    setProcessPlatform(platform);
    setAveHomeConfigurationRefusedAtBoot(home);
    evaluateAveHomeTrustAtBoot(home);

    expect(existsSync(defaultPrompt)).toBe(false);
    expect(() => new MemoryManager({ aveDir: home })).toThrow(AveHomeConfigurationRefusedWriteError);
    expect(existsSync(defaultPrompt)).toBe(false);
  } finally {
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    setProcessPlatform(actualPlatform);
    await cleanupTmpDir(home);
  }
});

it.runIf(process.platform === "win32").each(["index", "managed note"] as const)(
  "refuses %s writes before creating any entry under the drifted memory store",
  async (operation) => {
    const parent = mkdtempSync(join(tmpdir(), "memory-authority-"));
    const fixture = bootWindowsHomeDriftFixture(parent);
    try {
      const manager = new MemoryManager();
      const notes = join(fixture.home, "memories");
      unlinkSync(join(notes, "MEMORY.md"));
      const before = readdirSync(notes);
      fixture.restamp();

      const mutation = operation === "index"
        ? manager.updateMemoryIndexIfUnchanged("", "# Refused index")
        : manager.saveMemory("Refused title", "Refused note", {}, "user");
      await expect(mutation).rejects.toMatchObject({ reason: "permissions" });
      expect(readdirSync(notes)).toEqual(before);
    } finally {
      fixture.close();
      await cleanupTmpDir(parent);
    }
  },
);
