import { quitElectron } from './seeded-electron.js';
import { test, expect } from './fixtures.js';
import { openInlineSettings, closeInlineSettings } from './inline-settings.js';
import { admitFixturePlugins } from './admit-fixture-plugins.js';

test.use({ seedTogglePlugin: true, seedViewFixturePlugin: false });

// Toggle a loaded plugin and verify its own status and tool visibility, not another row's badge.
test('plugin-config Switch toggles a loaded plugin active/inactive and back', async ({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome, t }) => {
  // Seeded fixture files wait for the home trust review; admit them the way a user does before the plugin loads.
  const { app, mainWindow } = await admitFixturePlugins({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome });
  const settings = await openInlineSettings(app, mainWindow, 'plugin-config');
  try {
    const anyToggle = settings.locator('[data-testid^="plugin-config:enabled-toggle:"]').first();
    const hasToggle = await anyToggle
      .waitFor({ state: 'visible', timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    expect(hasToggle, 'Expected at least one runtime-loaded plugin with an active-state toggle').toBe(true);

    const pluginId = 'e2e-toggle-plugin';
    await settings.locator(`[data-testid="plugin-config:row:${pluginId}"]`).click();

    const toggle = settings.locator(`[data-testid="plugin-config:enabled-toggle:${pluginId}"]`);
    const detailStatus = settings.locator(`[data-testid="plugin-config:detail-status:${pluginId}"]`);
    const hiddenNote = settings.locator(`[data-testid="plugin-config:tools-hidden-note:${pluginId}"]`);

    await expect(toggle).toHaveAttribute('data-state', 'checked');
    await expect(detailStatus).toHaveText(t('pluginConfigTab.statusLoaded'));

    await toggle.click();
    await expect(toggle).toHaveAttribute('data-state', 'unchecked', { timeout: 15_000 });
    await expect(detailStatus).toHaveText(t('pluginConfigTab.statusDisabled'), { timeout: 15_000 });
    await expect(hiddenNote).toBeVisible({ timeout: 15_000 });

    await toggle.click();
    await expect(toggle).toHaveAttribute('data-state', 'checked', { timeout: 15_000 });
    await expect(detailStatus).toHaveText(t('pluginConfigTab.statusLoaded'), { timeout: 15_000 });
    await expect(hiddenNote).toHaveCount(0);
  } finally {
    await closeInlineSettings(app, settings).catch(() => {});
    await quitElectron(app);
  }
});

test('an option keeps the keyboard after Space, while its save restarts the extension and the options are read again', async ({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome }) => {
  const { app, mainWindow } = await admitFixturePlugins({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome });
  const settings = await openInlineSettings(app, mainWindow, 'plugin-config');
  try {
    await settings.locator('[data-testid="plugin-config:row:e2e-toggle-plugin"]').click();
    const option = settings.locator('[id="pcfg:e2e-toggle-plugin:notify"]');
    await expect(option).toBeEnabled({ timeout: 15_000 });
    for (const checked of ['true', 'false', 'true']) {
      await option.focus();
      await mainWindow.keyboard.press('Space');
      await expect(option).toHaveAttribute('aria-checked', checked);
      // The save restarts the extension; the options are read again within about a second.
      const lost = await option.evaluate(async (element) => {
        const ends = performance.now() + 2_500;
        while (performance.now() < ends) {
          if (document.activeElement !== element) return document.activeElement?.tagName ?? 'nothing';
          await new Promise((resolve) => { requestAnimationFrame(resolve); });
        }
        return null;
      });
      expect(lost).toBeNull();
      await expect(option).toHaveAttribute('aria-checked', checked);
    }
  } finally {
    await closeInlineSettings(app, settings).catch(() => {});
    await quitElectron(app);
  }
});
