import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import { buildIsolatedElectronEnv, launchElectron, MAIN_ENTRY, setWindowSize } from "./seeded-electron.js";
import { closeInlineSettings } from "./inline-settings.js";

import type { TourState } from "../../../src/shared/tour-contract.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../src/shared/first-boot-tour.js";

function getTourStatePath(aveHome: string): string {
  return path.join(aveHome, "onboarding", "tour-state.v2.json");
}

function readTourState(aveHome: string): TourState | null {
  const tourStatePath = getTourStatePath(aveHome);
  if (!fs.existsSync(tourStatePath)) return null;
  return JSON.parse(fs.readFileSync(tourStatePath, "utf-8"));
}

test.describe("fresh workspace", () => {
  test.use({ onboardingCompleted: false, seedApiKey: false });

  test("a fresh keyless workspace shows Welcome, which can be skipped", async ({ app, mainWindow, aveHome }) => {
    await setWindowSize(app, 1280, 800);
    await expect(mainWindow.getByTestId("main-toolbar")).toBeVisible();
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible();
    await expect(mainWindow.getByTestId("welcome-dialog:open-provider-settings")).toBeVisible();

    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);

    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt === "string").toBe(true);
  });

  test("a late automatic start waits for the user to stop typing and never takes the caret mid-word", async ({ app, mainWindow }) => {
    await setWindowSize(app, 1280, 800);
    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
    const composer = mainWindow.getByTestId("composer-textarea").first();
    await composer.click();
    await composer.pressSequentially("hello", { delay: 60 });
    // A start the host sends that this window did not ask for is the automatic kind, as a delayed boot request would be.
    await mainWindow.evaluate(() => { void window.aveApi.tour.start("welcome-v1"); });
    await composer.pressSequentially(" there", { delay: 300 });
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("hello there");
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible({ timeout: 10_000 });
    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect(composer).toBeFocused();
  });

  test("provider settings hand back to Welcome when the user leaves them", async ({ app, mainWindow }) => {
    await setWindowSize(app, 1280, 800);
    await mainWindow.getByTestId("welcome-dialog:open-provider-settings").click();
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
    await expect(mainWindow.locator('[data-settings-section="llm-providers"]').first()).toBeVisible();
    await closeInlineSettings(app, mainWindow);
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible();
    await expect(mainWindow.getByTestId("welcome-dialog:step-label")).toContainText("1");
    await expect(mainWindow.getByTestId("welcome-dialog:provider-status")).toBeVisible();
  });

  test("a finished Welcome is stored and does not come back after a reload", async ({ app, mainWindow, aveHome }) => {
    await setWindowSize(app, 1280, 800);
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible();
    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt === "string").toBe(true);
    await mainWindow.reload();
    await mainWindow.getByTestId("main-toolbar").first().waitFor({ state: "visible", timeout: 60_000 });
    await mainWindow.waitForTimeout(3_000);
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
  });

  test("after a failed save, Close for now leaves no outcome and Welcome can still be finished after a reload", async ({ app, mainWindow, aveHome }) => {
    await setWindowSize(app, 1280, 800);
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible();
    // The onboarding folder becomes a file, so the host cannot write the outcome: a recoverable failure.
    const onboardingDir = path.dirname(getTourStatePath(aveHome));
    const parked = `${onboardingDir}.parked`;
    if (fs.existsSync(onboardingDir)) fs.renameSync(onboardingDir, parked);
    fs.writeFileSync(onboardingDir, "");
    try {
      await mainWindow.getByTestId("welcome-dialog:skip").click();
      const closeForNow = mainWindow.getByTestId("welcome-dialog:close-for-now");
      await expect(closeForNow).toBeFocused();
      await closeForNow.click();
      await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
    } finally {
      fs.rmSync(onboardingDir, { force: true });
      if (fs.existsSync(parked)) fs.renameSync(parked, onboardingDir);
    }
    expect(readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt).toBeUndefined();

    await mainWindow.reload();
    await mainWindow.getByTestId("main-toolbar").first().waitFor({ state: "visible", timeout: 60_000 });
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible({ timeout: 15_000 });
    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt === "string").toBe(true);
  });
});

test.describe("upgraded workspace", () => {
  test.use({ onboardingCompleted: true, seedApiKey: false });

  test("a legacy settings completion is imported once and never shows Welcome", async ({ app, mainWindow, aveHome, tempHome, userDataDir }) => {
    await setWindowSize(app, 1280, 800);
    await expect(mainWindow.getByTestId("main-toolbar")).toBeVisible();
    await expect.poll(() => readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.completedAt).toEqual(expect.any(String));
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
    const tourStatePath = getTourStatePath(aveHome);
    const imported = fs.readFileSync(tourStatePath, "utf-8");
    const importedAt = fs.statSync(tourStatePath).mtimeMs;
    await app.close();

    const relaunched = await launchElectron({
      args: [MAIN_ENTRY, `--user-data-dir=${userDataDir}`, "--no-sandbox"],
      env: buildIsolatedElectronEnv({
        HOME: tempHome,
        USERPROFILE: tempHome,
        AVE_DEV: "1",
        AVE_E2E: "1",
        AVE_HOME: aveHome,
        NODE_ENV: "test",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
      }),
      timeout: 30_000,
    });
    try {
      const win = await relaunched.firstWindow();
      await win.locator('[data-testid="main-toolbar"]').first().waitFor({ state: "visible", timeout: 60_000 });
      await setWindowSize(relaunched, 1280, 800);
      // The controller reads tour state on mount; give Welcome the time it would need to appear.
      await win.waitForTimeout(3_000);
      await expect(win.getByTestId("welcome-dialog")).toHaveCount(0);
      expect(fs.readFileSync(tourStatePath, "utf-8")).toBe(imported);
      expect(fs.statSync(tourStatePath).mtimeMs).toBe(importedAt);
      const settings = JSON.parse(fs.readFileSync(path.join(userDataDir, "ave-settings.json"), "utf-8")) as {
        features?: { onboardingCompleted?: boolean };
      };
      expect(settings.features?.onboardingCompleted).toBe(true);
    } finally {
      await relaunched.close().catch(() => {});
    }
  });
});
