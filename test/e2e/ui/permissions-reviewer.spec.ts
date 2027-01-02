import { test, expect } from './fixtures.js';
import { openInlineSettings, closeInlineSettings } from './inline-settings.js';
import { TEST_IDS, execModeTestId } from "../../../src/shared/test-ids.js";

// Auto mode owns implicit review; settings expose only the execution policy axis.
test('reviewer prompt stays collapsed inside the auto-verification policy row', async ({ app, mainWindow }) => {
  const settingsPage = await openInlineSettings(app, mainWindow, 'permissions');

  await expect(settingsPage.getByTestId(execModeTestId("auto"))).toBeVisible();

  await settingsPage.locator('#exec-mode-auto-radio').click();

  const autoRow = settingsPage.getByTestId(execModeTestId("auto"));
  await expect(autoRow.getByTestId(TEST_IDS.reviewerPromptPanel)).toBeVisible();
  await expect(settingsPage.getByText('검증 프롬프트')).toHaveCount(0);
  await autoRow.getByTestId(TEST_IDS.reviewerPromptPanel).locator('summary').click();
  await expect(autoRow.getByTestId('reviewer-system-prompt')).toContainText('UNTRUSTED_INPUT');

  await closeInlineSettings(app, settingsPage);
});

test('switching exec-mode away from auto hides the reviewer prompt collapse again', async ({ app, mainWindow }) => {
  const settingsPage = await openInlineSettings(app, mainWindow, 'permissions');

  await settingsPage.locator('#exec-mode-auto-radio').click();
  await expect(settingsPage.getByTestId(execModeTestId("auto")).getByTestId(TEST_IDS.reviewerPromptPanel)).toBeVisible();

  await settingsPage.locator('#exec-mode-strict-radio').click();
  await expect(settingsPage.getByTestId(TEST_IDS.reviewerPromptPanel)).toHaveCount(0);

  await closeInlineSettings(app, settingsPage);
});

test('an unanswered card never closes by default, and the one setting saves a choice; no owner-away setting stands beside it', async ({ app, mainWindow }) => {
  const settingsPage = await openInlineSettings(app, mainWindow, 'permissions');
  const close = settingsPage.getByTestId('unanswered-card-close');
  await expect(close).toHaveValue('0');
  await expect(settingsPage.getByTestId('owner-away-auto-skip')).toHaveCount(0);
  await close.selectOption('5');
  await expect.poll(async () => settingsPage.evaluate(async () =>
    (await window.aveApi.getSettings()).permissions,
  )).toEqual({ unansweredCardCloseMinutes: 5 });
  await settingsPage.screenshot({ path: test.info().outputPath('unanswered-card-settings.png') });
  await closeInlineSettings(app, settingsPage);
  await openInlineSettings(app, mainWindow, 'permissions');
  await expect(settingsPage.getByTestId('unanswered-card-close')).toHaveValue('5');
  await closeInlineSettings(app, settingsPage);
});
