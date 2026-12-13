import { expect, test } from "./fixtures.js";

test("the release badge receives pointer input in the title bar and opens its notes", async ({ mainWindow, t }) => {
  const { version } = await mainWindow.evaluate(() => window.aveApi.getAppInfo());
  test.skip(version !== "0.16.0", "The 0.16 badge is eligible only in the matching release");

  const badge = mainWindow.getByRole("button", { name: t("releaseNotes.title", { version: "0.16" }), exact: true });
  const dismiss = mainWindow.getByRole("button", { name: t("releaseNotes.dismissBadge") });
  for (const button of [badge, dismiss]) {
    await expect(button).toBeVisible();
    await expect(button.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const target = document.elementFromPoint(x + width / 2, y + height / 2);
      return element.closest('[data-testid^="custom-titlebar"]') !== null && element.contains(target);
    })).resolves.toBe(true);
    await button.click({ trial: true });
  }
  await badge.click();

  const notes = mainWindow.locator('[data-settings-section="getting-started-release-notes"]');
  await expect(notes).toBeInViewport();
  await expect(notes).toBeFocused();
  await expect(badge).toHaveCount(0);
});
