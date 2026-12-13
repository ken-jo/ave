import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import { buildIsolatedElectronEnv, launchElectron, MAIN_ENTRY, setWindowSize } from "./seeded-electron.js";
import { closeInlineSettings } from "./inline-settings.js";

import type { Page } from "@playwright/test";
import type { OnboardingDecision, TourState } from "../../../src/shared/tour-contract.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../src/shared/first-boot-tour.js";

const TYPING_QUIET_PERIOD_MS = 1_500;
const MAX_STARTUP_DELAY_MS = 1_500;

function getTourStatePath(aveHome: string): string {
  return path.join(aveHome, "onboarding", "tour-state.v2.json");
}

function readTourState(aveHome: string): TourState | null {
  const tourStatePath = getTourStatePath(aveHome);
  if (!fs.existsSync(tourStatePath)) return null;
  return JSON.parse(fs.readFileSync(tourStatePath, "utf-8"));
}

/** Wait for boot to settle, then read the renderer’s actual calls independently of the host decision. */
async function startupDecision(page: Page): Promise<OnboardingDecision & { rendererWelcomeStarts: number }> {
  const shell = page.getByTestId("app-shell");
  await expect(shell).toHaveAttribute("data-welcome-boot-ready", "true", { timeout: 60_000 });
  await page.evaluate(async (maxStartupDelay) => {
    await new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: maxStartupDelay }));
    await new Promise<void>((resolve) => setTimeout(resolve, maxStartupDelay));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }, MAX_STARTUP_DELAY_MS);
  const rendererWelcomeStarts = Number(await shell.getAttribute("data-welcome-start-count") ?? Number.NaN);
  const decision = await page.evaluate(async () => {
    const result = await window.aveApi.tour.getState();
    if (!result.ok) throw new Error(`tour state unreadable: ${result.error}`);
    return result.decision;
  });
  return { ...decision, rendererWelcomeStarts };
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
    await composer.fill("hello");
    // The user is mid-word in an IME composition when the start lands.
    await composer.evaluate((element) => {
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    });
    // A start the host sends that this window did not ask for is the automatic kind, as a delayed boot request would be. The
    // host sends the start to the window before it answers, so once this resolves the window has accepted it.
    const accepted = await mainWindow.evaluate(() => window.aveApi.tour.start("welcome-v1"));
    expect(accepted).toMatchObject({ ok: true });
    // Let the accepted start commit and paint.
    await mainWindow.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("hello");

    // The composition commits; Welcome comes once the editor has been quiet, and gives the caret back when it closes.
    const shownBeforeQuiet = await composer.evaluate(async (element, checkpointMs) => {
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
      await new Promise<void>((resolve) => setTimeout(resolve, checkpointMs));
      return document.querySelector('[data-testid="welcome-dialog"]') !== null;
    }, TYPING_QUIET_PERIOD_MS - 200);
    expect(shownBeforeQuiet).toBe(false);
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

  test("a skipped Welcome is stored and does not come back after a reload", async ({ app, mainWindow, aveHome }) => {
    await setWindowSize(app, 1280, 800);
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible();
    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt === "string").toBe(true);
    await mainWindow.reload();
    expect(await startupDecision(mainWindow)).toMatchObject({ welcomeOutcome: "dismissed", autoWelcome: false, rendererWelcomeStarts: 0 });
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
  });

  test("after a failed save, Close for now leaves no outcome and Welcome can still be finished after a reload", async ({ app, mainWindow, aveHome }) => {
    await setWindowSize(app, 1280, 800);
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible();
    // The shown record is written first; the failure must hit the outcome write, not race the seen write.
    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.seenAt === "string").toBe(true);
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
    // The partial record survived: shown, with no outcome.
    const record = readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID];
    expect(record?.seenAt).toEqual(expect.any(String));
    expect(record?.completedAt).toBeUndefined();
    expect(record?.dismissedAt).toBeUndefined();

    await mainWindow.reload();
    await mainWindow.getByTestId("main-toolbar").first().waitFor({ state: "visible", timeout: 60_000 });
    await expect(mainWindow.getByTestId("welcome-dialog")).toBeVisible({ timeout: 15_000 });
    await mainWindow.getByTestId("welcome-dialog:skip").click();
    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt === "string").toBe(true);
  });
});

test.describe("configured workspace", () => {
  // A configured provider means the host does not start Welcome by itself; the window asks for it, as Help does.
  test.use({ onboardingCompleted: false, seedApiKey: true });

  test("finishing Welcome at step 2 is stored as a completion and read back after a reload", async ({ app, mainWindow, aveHome }) => {
    await setWindowSize(app, 1280, 800);
    expect(await startupDecision(mainWindow)).toMatchObject({ welcomeOutcome: null, autoWelcome: false, rendererWelcomeStarts: 0 });
    await mainWindow.evaluate(() => { void window.aveApi.tour.start("welcome-v1"); });
    const dialog = mainWindow.getByTestId("welcome-dialog");
    await expect(dialog).toBeVisible();
    await mainWindow.getByTestId("welcome-dialog:continue").click();
    // Continue hands focus to the new step's heading, not to the button that replaced it.
    await expect(dialog.getByRole("heading")).toBeFocused();
    await mainWindow.getByTestId("welcome-dialog:go-to-chat").click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => typeof readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.completedAt === "string").toBe(true);
    expect(readTourState(aveHome)?.scenarios[FIRST_BOOT_SCENARIO_ID]?.dismissedAt).toBeUndefined();

    await mainWindow.reload();
    expect(await startupDecision(mainWindow)).toMatchObject({ welcomeOutcome: "completed", autoWelcome: false, rendererWelcomeStarts: 0 });
    await expect(mainWindow.getByTestId("welcome-dialog")).toHaveCount(0);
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
      expect(await startupDecision(win)).toMatchObject({ welcomeOutcome: "completed", autoWelcome: false, rendererWelcomeStarts: 0 });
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
