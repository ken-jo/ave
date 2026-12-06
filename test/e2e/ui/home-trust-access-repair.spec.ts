import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestT } from "./i18n.js";
import { openInlineSettings } from "./inline-settings.js";
import { startScriptedModel } from "./scripted-model.js";
import { buildLlmSettings, builtMainExists, launchSeededElectron, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

const t = makeTestT("ko");
const MEMORY_KEY = "memories/MEMORY.md";
const MEMORY_TEXT = "# Memory\n\nhome-trust-access-repair fixture\n";
// BUILTIN\Guests by SID, so the grant does not depend on the account names of the Windows language.
const GUESTS = "*S-1-5-32-546";

const icacls = (path: string, ...args: string[]) => execFileSync("icacls", [path, ...args], { encoding: "utf8", windowsHide: true });
const hasGuests = (path: string) => /\\Guests:/u.test(icacls(path));

if (process.platform === "win32") {
  test("another account's read access on a home file is repaired from the permissions review", async () => {
    test.skip(!builtMainExists(), "dist/src/main/main.js not built; run bun run build first");
    test.setTimeout(150_000);
    const model = await startScriptedModel([{ text: "OK." }]);
    let context: SeededElectronContext | undefined;
    let memoryPath = "";
    try {
      const settings = buildLlmSettings("openai-compatible", model.model);
      (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
      context = await launchSeededElectron({
        sessionTitle: "Home trust repair",
        historyRows: [{ role: "user", content: "Home trust repair" }],
        settings,
        seedApiKey: true,
        prepareHome: (aveHome) => {
          memoryPath = join(aveHome, ...MEMORY_KEY.split("/"));
          mkdirSync(join(aveHome, "memories"), { recursive: true });
          writeFileSync(memoryPath, MEMORY_TEXT);
          // An explicit, non-inherited read grant on this one file; the home root keeps its own DACL.
          icacls(memoryPath, "/grant", `${GUESTS}:(RX)`);
          expect(hasGuests(memoryPath)).toBe(true);
        },
      });
      const { app, page } = context;
      expect(hasGuests(memoryPath)).toBe(true);

      await openInlineSettings(app, page, "permissions");
      const row = page.getByTestId("home-trust-row").and(page.locator(`[data-key="${MEMORY_KEY}"]`));
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(row).toContainText(t("permissionsTab.homeTrustReasonForeignRead"));
      const repair = row.getByTestId("home-trust-repair-access");
      await expect(repair).toHaveText(t("permissionsTab.homeTrustRepairAccess"));
      await page.screenshot({ path: test.info().outputPath("home-trust-foreign-read.png"), animations: "disabled" });

      await repair.click();
      await expect(row.getByTestId("home-trust-access-repaired")).toHaveText(t("permissionsTab.homeTrustAccessRepaired"), { timeout: 15_000 });
      await expect(page.getByTestId("home-trust-error")).toHaveCount(0);
      expect(hasGuests(memoryPath)).toBe(false);
      expect(existsSync(memoryPath)).toBe(true);
      expect(readFileSync(memoryPath, "utf8")).toBe(MEMORY_TEXT);
    } finally {
      try {
        if (context) await teardownSeededElectron(context, { terminate: true });
      } finally { await model.close(); }
    }
  });
}
