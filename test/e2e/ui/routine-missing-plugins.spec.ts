import { test, expect } from "@playwright/test";
import type { ElectronApplication } from "playwright";
import { openInlineSettings } from "./inline-settings.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildE2eBaseSettings, buildIsolatedElectronEnv, MAIN_ENTRY, launchElectron } from "./seeded-electron.js";
import { e2eSettingsFile } from "./settings-file.js";

test("missing-plugin routines retain their status and can be removed", async ({}, testInfo) => {
  const root = mkdtempSync(join(tmpdir(), "routine-missing-e2e-"));
  const userData = join(root, "user-data");
  const aveHome = join(root, "profile");
  mkdirSync(userData, { recursive: true });
  mkdirSync(join(aveHome, "routine"), { recursive: true });
  writeFileSync(e2eSettingsFile(aveHome), JSON.stringify(buildE2eBaseSettings(true, "en")));
  const now = new Date(Date.now() - 60_000).toISOString();
  const routinePath = join(aveHome, "routine", "routines.json");
  writeFileSync(routinePath, JSON.stringify({ version: 2, routines: [
    { id: "missing", title: "Unavailable summary", trigger: "schedule", execution: "llm-session", prePrompt: "Summarize", createdAt: now,
      schedule: { at: now }, scope: { pluginIds: { mode: "allow", ids: ["absent-plugin"] }, forcedPluginIds: [], directories: [] } },
    { id: "partial", title: "Partial summary", trigger: "schedule", execution: "llm-session", createdAt: now,
      schedule: { at: now }, lastFiredAt: now, needsAttention: { missingPluginIds: ["other-plugin"] } },
  ] }));
  const launch = () => launchElectron({
    args: [MAIN_ENTRY, `--user-data-dir=${userData}`, "--no-sandbox"],
    env: Object.fromEntries(Object.entries(buildIsolatedElectronEnv({ HOME: root, USERPROFILE: root, AVE_HOME: aveHome, AVE_DEV: "1", AVE_E2E: "1", AVE_MAIN_ENTRY: MAIN_ENTRY, NODE_ENV: "test", ELECTRON_DISABLE_SECURITY_WARNINGS: "1" })).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  });
  let app: ElectronApplication | undefined;
  try {
    // routines.json was written outside Ave, so home trust holds it back until it is reviewed: the store does not load it.
    // Approve it the way a user does, in Settings > Permissions, then restart for the store to read it.
    app = await launch();
    const reviewPage = await app.firstWindow();
    await reviewPage.getByTestId("main-toolbar").first().waitFor({ timeout: 60_000 });
    const settings = await openInlineSettings(app, reviewPage, "permissions");
    const pendingRoutines = settings.getByTestId("home-trust-row").filter({ hasText: "routine/routines.json" });
    await pendingRoutines.getByTestId("home-trust-approve").click();
    await expect(pendingRoutines).toHaveCount(0);
    await app.close();
    app = undefined;

    app = await launch();
    const page = await app.firstWindow();
    await page.getByTestId("main-toolbar").first().waitFor({ timeout: 60_000 });
    await page.getByTestId("sidebar-routines").click();
    const panel = page.getByTestId("schedule-panel");
    const skipped = panel.getByTestId("schedule-attention-row").filter({ hasText: "Unavailable summary" });
    const partial = panel.getByTestId("schedule-attention-row").filter({ hasText: "Partial summary" });
    await expect(skipped.getByRole("status")).toContainText("Skipped:", { timeout: 45_000 });
    await expect(skipped.getByRole("status")).toContainText("absent-plugin");
    await expect(partial.getByRole("status")).toContainText("Needs attention:");
    await expect(partial.getByRole("status")).toContainText("other-plugin");
    const stored = JSON.parse(readFileSync(routinePath, "utf8"));
    expect(stored.routines.find((row: { id: string }) => row.id === "missing").lastFiredAt).toBeUndefined();
    await page.screenshot({ path: testInfo.outputPath("routine-status-desktop.png"), fullPage: true });
    await skipped.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(skipped).toHaveCount(0);
    await partial.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(panel.getByTestId("schedule-attention-row")).toHaveCount(0);
    // A user delete applies at once behind an undo toast; the store write lands when the undo window closes.
    await expect.poll(() => JSON.parse(readFileSync(routinePath, "utf8")).routines, { timeout: 20_000 }).toEqual([]);
  } finally {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
