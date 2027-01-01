import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAIN_WINDOW_MIN_HEIGHT, MAIN_WINDOW_MIN_WIDTH } from "../../../src/shared/shell-geometry.js";
import { expect, test } from "./fixtures.js";
import { buildIsolatedElectronEnv, launchElectron, quitElectron, setWindowSize } from "./seeded-electron.js";

const rowSelector = '[data-notice-id="release-notes"]';
const notesSelector = '[data-settings-section="getting-started-release-notes"]';

test.beforeEach(async ({ app, mainWindow }) => {
  const { version } = await mainWindow.evaluate(() => window.aveApi.getAppInfo());
  test.skip(version !== "0.18.0", "The entry is eligible only in the matching release");
  await setWindowSize(app, 1280, 800);
  // News: a dot, not the number.
  await expect(mainWindow.getByTestId("notification-bell-unread")).toBeVisible();
  await expect(mainWindow.getByTestId("notification-bell-count")).toHaveCount(0);
});

test("preserves every title-bar hit target at minimum width with the sidebar collapsed", async ({ app, mainWindow }) => {
  test.skip(process.platform !== "darwin" && process.platform !== "win32", "Coverage for macOS and Windows chrome");
  const toggle = mainWindow.getByTestId("sidebar-collapse-toggle");
  if (await toggle.getAttribute("aria-pressed") === "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await setWindowSize(app, MAIN_WINDOW_MIN_WIDTH, MAIN_WINDOW_MIN_HEIGHT);

  const band = mainWindow.getByTestId(process.platform === "darwin" ? "custom-titlebar-darwin" : "custom-titlebar");
  const toolbarIds = ["sidebar-collapse-toggle", "view-path-back", "view-path-forward", "toolbar-status-indicator", "toolbar-more-menu-trigger", "notification-bell"];
  if (process.platform === "win32") toolbarIds.push("titlebar-minimize", "titlebar-maximize", "titlebar-close");
  for (const id of toolbarIds) await expect(band.getByTestId(id)).toBeVisible();

  expect(await band.evaluate((element, ids) => {
    return ids.map((id) => {
      const button = element.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
      if (!button) throw new Error(`Missing title-bar control ${id}`);
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { id, hit: button.contains(hit) || (button.disabled && hit === button.parentElement) };
    });
  }, toolbarIds)).toEqual(toolbarIds.map((id) => ({ id, hit: true })));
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

    await mainWindow.getByTestId("notification-bell").click();
    const row = mainWindow.locator(rowSelector);
    await expect(row).toContainText(t("releaseNotes.title", { version: "0.18.0" }));
    const open = row.getByRole("button", { name: t("releaseNotes.open"), exact: true });
    if (input === "pointer") await open.click();
    else await open.press("Enter");

    await expect(search).toHaveValue("");
    await expect(modified).toHaveAttribute("aria-pressed", "false");
    const notes = mainWindow.locator(notesSelector);
    await expect(notes).toBeInViewport();
    await expect(notes).toBeFocused();
    await mainWindow.getByTestId("notification-bell").click();
    await expect(mainWindow.getByTestId("notification-center")).toBeVisible();
    await expect(row).toHaveCount(0);
  });

  test(`clears the entry for good using ${input}`, async ({ app, mainWindow, userDataDir, tempHome, aveHome }) => {
    await mainWindow.getByTestId("notification-bell").click();
    const dismiss = mainWindow.locator(rowSelector).getByTestId("notification-history-clear");
    if (input === "pointer") await dismiss.click();
    else await dismiss.press("Space");
    await expect(mainWindow.locator(rowSelector)).toHaveCount(0);
    await expect(mainWindow.locator(notesSelector)).toHaveCount(0);

    if (input === "keyboard") {
      // The entry goes at once, its state is saved after that: a quit in between would lose the save.
      await expect.poll(async () => {
        const tour = await mainWindow.evaluate(() => globalThis.window.aveApi.tour.getState());
        return tour.ok && tour.state.scenarios["release-0.18.0"]?.seenAt !== undefined;
      }).toBe(true);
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
          state: { scenarios: { "release-0.18.0": { seenAt: expect.any(String) } } },
        });
        await window.getByTestId("notification-bell").click();
        await expect(window.getByTestId("notification-center")).toBeVisible();
        await expect(window.locator(rowSelector)).toHaveCount(0);
      } finally {
        await quitElectron(relaunched);
      }
    }
  });
}
