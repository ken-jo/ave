import { test, expect } from './fixtures.js';

// Verify persistent composer identity without depending on platform emoji glyphs.
test('composer status row exposes permission and one model button that changes reasoning', async ({ mainWindow }, testInfo) => {
  const row = mainWindow.locator('[data-testid="iab-status-row"]');
  await expect(row).toBeVisible({ timeout: 15_000 });

  const permission = row.locator('[data-testid="iab-status-permission"]');
  await expect(permission).toBeVisible();
  await expect(permission).toHaveAttribute('data-mode', /^(default|strict|auto|allow)$/);
  await expect(permission).toHaveAttribute('title', /.+/);

  const model = row.locator('[data-testid="iab-status-model"]');
  await expect(model).toBeVisible();
  await expect(model).toHaveAttribute('title', /.+/);

  const level = model.getByTestId('iab-status-reasoning');
  await expect(level).toBeVisible();
  await expect(level.getByTestId('iab-reasoning-gauge')).toBeVisible();
  await expect(row.getByTestId('iab-status-reasoning')).toHaveCount(1);
  const previous = await model.getAttribute('title');
  await level.click();
  const picker = mainWindow.getByTestId('model-quick-picker');
  const range = picker.getByTestId('reasoning-range');
  await expect(range).toBeEnabled();
  const increase = (await range.inputValue()) === '0';
  const next = increase ? await range.getAttribute('max') : '0';
  if (!next) throw new Error('Reasoning range has no upper bound');
  await range.press(increase ? 'End' : 'Home');
  await expect(range).toHaveValue(next);
  await expect(level).toHaveAttribute('data-level', next);
  await expect(level.getByTestId('iab-reasoning-gauge')).toHaveAttribute('data-level', next);
  await range.press('Escape');
  await expect(picker).toBeHidden();
  const title = await model.getAttribute('title');
  if (!title) throw new Error('Model button must name the current reasoning level');
  expect(title).not.toBe(previous);
  await expect(model).toHaveAccessibleName(title);
  await mainWindow.screenshot({ path: testInfo.outputPath('model-reasoning.png') });
  await model.click();
  await expect(range).toHaveValue(next);
});

test('composer status row does not render the deprecated account identity', async ({ mainWindow }) => {
  const row = mainWindow.locator('[data-testid="iab-status-row"]');
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row).not.toContainText(/[a-zA-Z0-9_-]+@[a-zA-Z0-9_.-]+/);
});
