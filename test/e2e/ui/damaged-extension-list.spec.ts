import { test, expect } from "@playwright/test";
import type { ElectronApplication, Page } from "playwright";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestT } from "./i18n.js";
import { openInlineSettings } from "./inline-settings.js";
import { buildE2eBaseSettings, buildIsolatedElectronEnv, MAIN_ENTRY, launchElectron } from "./seeded-electron.js";
import { e2eSettingsFile } from "./settings-file.js";

const t = makeTestT("ko");
const KEY = "plugins/registry.json";
const where = { tabPermissions: t("settingsContent.tabPermissions"), homeTrustTitle: t("permissionsTab.homeTrustTitle") };

for (const [damage, text] of [
  ["cut off", '{"version":1,"plugins":[{"id":"kept"'],
  ["holding a damaged row", '{"version":1,"plugins":[{"id":7}]}'],
] as const) {
  // biome-ignore lint/correctness/noEmptyPattern: the test runner requires a destructured first parameter, and this test takes no fixture.
  test(`Ave opens with an approved list of extensions that is ${damage}, and the list can be removed`, async ({}, testInfo) => {
    test.setTimeout(150_000);
    const root = mkdtempSync(join(tmpdir(), "damaged-list-e2e-"));
    const userData = join(root, "user-data");
    const aveHome = join(root, "profile");
    mkdirSync(userData, { recursive: true });
    mkdirSync(aveHome);
    writeFileSync(e2eSettingsFile(aveHome), JSON.stringify(buildE2eBaseSettings(true, "ko")));
    const registryPath = join(aveHome, "plugins", "registry.json");
    let app: ElectronApplication | undefined;
    const start = async (): Promise<{ app: ElectronApplication; page: Page }> => {
      app = await launchElectron({
        args: [MAIN_ENTRY, `--user-data-dir=${userData}`, "--no-sandbox"],
        env: buildIsolatedElectronEnv({ HOME: root, USERPROFILE: root, AVE_HOME: aveHome, AVE_DEV: "1", AVE_E2E: "1", AVE_MAIN_ENTRY: MAIN_ENTRY, NODE_ENV: "test", ELECTRON_DISABLE_SECURITY_WARNINGS: "1" }),
      });
      const page = await app.firstWindow();
      await page.getByTestId("main-toolbar").first().waitFor({ timeout: 60_000 });
      return { app, page };
    };
    try {
      await (await start()).app.close();
      app = undefined;

      // An earlier version let the user approve the damaged file, so the manifest vouches for exactly these bytes.
      mkdirSync(join(aveHome, "plugins"), { recursive: true });
      writeFileSync(registryPath, text);
      const manifestPath = join(aveHome, "config", ".ave-trust-manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.entries[KEY] = { current: createHash("sha256").update(text).digest("hex") };
      writeFileSync(manifestPath, JSON.stringify(manifest));

      const damaged = await start();
      let settings = await openInlineSettings(damaged.app, damaged.page, "plugin-config");
      await expect(settings.getByTestId("plugin-config:registry-unreadable")).toContainText(t("pluginConfigTab.registryUnreadableDetail", where));
      await damaged.page.screenshot({ path: testInfo.outputPath("extensions.png") });
      expect(readFileSync(registryPath, "utf8")).toBe(text);

      settings = await openInlineSettings(damaged.app, damaged.page, "permissions");
      const row = settings.getByTestId("home-trust-row").and(settings.locator(`[data-key="${KEY}"]`));
      await expect(row).toContainText(t("permissionsTab.homeTrustReasonDamaged"));
      await expect(row.getByTestId("home-trust-approve")).toHaveCount(0);
      await damaged.page.screenshot({ path: testInfo.outputPath("review.png") });
      await row.getByTestId("home-trust-remove").click();
      await damaged.page.getByTestId("home-trust-remove-confirm").click();
      await expect(row).toHaveCount(0);
      expect(existsSync(registryPath)).toBe(false);
      await damaged.app.close();
      app = undefined;

      const after = await start();
      settings = await openInlineSettings(after.app, after.page, "plugin-config");
      await expect(settings.getByText(t("pluginConfigTab.noPluginsInstalled"))).toBeVisible();
      await expect(settings.getByTestId("plugin-config:registry-unreadable")).toHaveCount(0);
    } finally {
      await app?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
