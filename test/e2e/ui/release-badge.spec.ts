import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAIN_WINDOW_MIN_HEIGHT, MAIN_WINDOW_MIN_WIDTH } from "../../../src/shared/shell-geometry.js";
import { expect, test } from "./fixtures.js";
import { buildIsolatedElectronEnv, launchElectron, quitElectron, setWindowSize } from "./seeded-electron.js";

const openBadgeId = "release-badge:open";
const dismissBadgeId = "release-badge:dismiss";
const notesSelector = '[data-settings-section="getting-started-release-notes"]';

test.beforeEach(async ({ app, mainWindow }) => {
  const { version } = await mainWindow.evaluate(() => window.aveApi.getAppInfo());
  test.skip(version !== "0.16.0", "The badge is eligible only in the matching release");
  await setWindowSize(app, 1280, 800);
  await expect(mainWindow.getByTestId(openBadgeId)).toBeVisible();
});

test("preserves every title-bar hit target at minimum width with the sidebar collapsed", async ({ app, mainWindow, t }) => {
  test.skip(process.platform !== "darwin" && process.platform !== "win32", "Coverage for macOS and Windows chrome");
  const toggle = mainWindow.getByTestId("sidebar-collapse-toggle");
  if (await toggle.getAttribute("aria-pressed") === "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await setWindowSize(app, MAIN_WINDOW_MIN_WIDTH, MAIN_WINDOW_MIN_HEIGHT);

  const band = mainWindow.getByTestId(process.platform === "darwin" ? "custom-titlebar-darwin" : "custom-titlebar");
  const toolbarIds = ["sidebar-collapse-toggle", "view-path-back", "view-path-forward", "toolbar-status-indicator", "toolbar-more-menu-trigger", "notification-bell"];
  if (process.platform === "win32") toolbarIds.push("titlebar-minimize", "titlebar-maximize", "titlebar-close");
  for (const id of toolbarIds) await expect(band.getByTestId(id)).toBeVisible();

  const badge = band.getByTestId(openBadgeId);
  if (process.platform === "darwin") {
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAccessibleName(t("releaseNotes.title", { version: "0.16" }));
    await expect(badge.getByText(t("releaseNotes.title", { version: "0.16" }))).toBeHidden();
  } else {
    await expect(badge).toBeHidden();
  }
  await expect(band.getByTestId(dismissBadgeId)).toBeHidden();
  expect(await band.evaluate((element, ids) => {
    const badgeRect = element.querySelector('[data-testid="release-badge:open"]')?.parentElement?.getBoundingClientRect();
    return ids.map((id) => {
      const button = element.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
      if (!button) throw new Error(`Missing title-bar control ${id}`);
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const overlap = badgeRect && badgeRect.width > 0 && badgeRect.height > 0 &&
        rect.left < badgeRect.right && rect.right > badgeRect.left &&
        rect.top < badgeRect.bottom && rect.bottom > badgeRect.top;
      return { id, hit: button.contains(hit) || (button.disabled && hit === button.parentElement), overlap: Boolean(overlap) };
    });
  }, toolbarIds)).toEqual(toolbarIds.map((id) => ({ id, hit: true, overlap: false })));
});

for (const input of ["pointer", "keyboard"] as const) {
  test(`opens the notes using ${input} from filtered Settings`, async ({ mainWindow, t }) => {
    await mainWindow.getByTestId("sidebar-settings").click();
    const search = mainWindow.getByRole("searchbox", { name: t("settingsContent.search") });
    const modified = mainWindow.getByRole("button", { name: t("settingsEditor.modifiedOnly") });
    if (input === "pointer") {
      await modified.click();
      await expect(modified).toHaveAttribute("aria-pressed", "true");
    } else {
      await search.fill("unrelated search");
      await expect(search).toHaveValue("unrelated search");
    }

    const badge = mainWindow.getByTestId(openBadgeId);
    if (input === "pointer") await badge.click();
    else await badge.press("Enter");

    await expect(search).toHaveValue("");
    await expect(modified).toHaveAttribute("aria-pressed", "false");
    const notes = mainWindow.locator(notesSelector);
    await expect(notes).toBeInViewport();
    await expect(notes).toBeFocused();
    await expect(badge).toHaveCount(0);
  });

  test(`dismisses the badge using ${input}`, async ({ app, mainWindow, userDataDir, tempHome, aveHome }) => {
    const dismiss = mainWindow.getByTestId(dismissBadgeId);
    if (input === "pointer") await dismiss.click();
    else await dismiss.press("Space");
    await expect(mainWindow.getByTestId(openBadgeId)).toHaveCount(0);
    await expect(mainWindow.locator(notesSelector)).toHaveCount(0);

    if (input === "keyboard") {
      await quitElectron(app);
      const mainEntry = resolve(fileURLToPath(new URL("../../..", import.meta.url)), "dist/src/main/main.js");
      const relaunched = await launchElectron({
        args: [mainEntry, `--user-data-dir=${userDataDir}`],
        env: buildIsolatedElectronEnv({
          HOME: tempHome, USERPROFILE: tempHome, AVE_HOME: aveHome,
          AVE_DEV: "1", AVE_E2E: "1", NODE_ENV: "test",
        }),
        timeout: 30_000,
      });
      try {
        const window = await relaunched.firstWindow();
        await expect(window.getByTestId("main-toolbar")).toBeVisible({ timeout: 60_000 });
        await setWindowSize(relaunched, 1280, 800);
        const tour = await window.evaluate(() => globalThis.window.aveApi.tour.getState());
        expect(tour).toMatchObject({
          ok: true,
          decision: { returning: true },
          state: { scenarios: { "release-0.16.0": { seenAt: expect.any(String) } } },
        });
        await expect(window.getByTestId(openBadgeId)).toHaveCount(0);
      } finally {
        await quitElectron(relaunched);
      }
    }
  });
}
