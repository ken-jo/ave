import { useTempPaths as configureTempPaths } from "../../__tests__/test-helpers.js";
import { usePreparedConfigurationHome as configurePreparedHome } from "../../__tests__/support/configuration-owner.js";

const freshHome = configureTempPaths("permission-settings-home-", ".ave");
beforeEach(() => vi.stubEnv("AVE_HOME", freshHome()));
configurePreparedHome();
afterEach(() => vi.unstubAllEnvs());

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSettingsService } from "../../__tests__/support/settings-service.js";
import { aveHome, AveHomeConfigurationRefusedWriteError, setAveHomeConfigurationRefusedAtBoot } from "../../shared/ave-home.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { withAveHomeConfigurationWrite } from "../../shared/ave-home-configuration-access.js";
import { writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { permissionSettingsPath, writePermissionSettings, setJudgeSettingsPersist } from "../../permissions/permission-settings-store.js";

let userDataPath: string;
beforeEach(() => {
  userDataPath = mkdtempSync(join(tmpdir(), "settings-permission-independence-"));
});
afterEach(async () => { await cleanupTmpDir(userDataPath); });

it.each(["{}", "{broken"])("says why a save is refused while the home is refused, and keeps the file: %s", async (raw) => {
  const path = createSettingsService(userDataPath).getSettingsFilePath();
  writeFileSync(path, raw);
  const files = readdirSync(dirname(path)).sort();
  setAveHomeConfigurationRefusedAtBoot(aveHome());
  const attempt = createSettingsService(userDataPath).patch({ permissions: { unansweredCardCloseMinutes: 10 } });
  await expect(attempt).rejects.toBeInstanceOf(AveHomeConfigurationRefusedWriteError);
  await expect(attempt).rejects.toMatchObject({ reason: "permissions" });
  expect(readFileSync(path, "utf8")).toBe(raw);
  expect(readdirSync(dirname(path)).sort()).toEqual(files);
});

describe("application and permission settings store ownership", () => {
  it("preserves reviewer, judge model and directory choices across unrelated app settings saves", async () => {
    const settings = createSettingsService(userDataPath);
    await settings.patch({});
    const directory = join(userDataPath, "project");
    await writePermissionSettings({ additionalDirectories: [directory], reviewer: { mode: "disabled" } });
    await setJudgeSettingsPersist({ model: { vendor: "openai", model: "fixture-model" } }, undefined,
      { optionsFor: () => ["fixture-model"] });
    const permissionFile = permissionSettingsPath();
    const before = readFileSync(permissionFile, "utf8");
    const parsed = JSON.parse(before);
    expect(parsed.permissions).toMatchObject({ reviewer: { mode: "disabled" }, additionalDirectories: [directory],
      judge: { model: "openai/fixture-model" } });
    expect(settings.getSettingsFilePath()).not.toBe(permissionFile);
    await settings.patch({ chat: { autoCompact: !settings.get("chat").autoCompact }, permissions: { unansweredCardCloseMinutes: 10 } });
    expect(readFileSync(permissionFile, "utf8")).toBe(before);
    expect(createSettingsService(userDataPath).get("permissions")?.unansweredCardCloseMinutes).toBe(10);
  });

  it.each([
    '{"permissions":{"reviewer":{"mode":"invalid"},"judge":{"model":27},"additionalDirectories":["/synthetic/project"],"pendingWorkspaceRootRemovals":[{"malformed":true}]}}',
    '{"permissions":',
  ])("does not repair or overwrite unreadable permission data while saving app settings", async (raw) => {
    const settings = createSettingsService(userDataPath);
    await settings.patch({});
    const permissionFile = permissionSettingsPath();
    await withAveHomeConfigurationWrite(permissionFile, async (path) => { writeUtf8FileAtomicSync(path, raw, 0o600); });
    await settings.patch({ chat: { autoCompact: !settings.get("chat").autoCompact } });
    expect(readFileSync(permissionFile, "utf8")).toBe(raw);
  });
});
