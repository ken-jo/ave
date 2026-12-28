import { quitElectron } from './seeded-electron.js';
import { test, expect } from './fixtures.js';
import { openInlineSettings, closeInlineSettings } from './inline-settings.js';
import { admitFixturePlugins } from './admit-fixture-plugins.js';
import type { SandboxCapabilityInfo } from '../../../src/shared/sandbox-capability-info.js';

/** Check the live boot-store-to-preload path: a well-formed outcome must arrive and notice visibility must agree with it.
 * Do not hardcode an outcome that depends on platform defaults or installed native prerequisites. */

const GATE_ACTIONS = ['skip', 'activate', 'degrade', 'abort'] as const;

// Each test boots twice (seed, then admitted relaunch), and fixture setup counts toward the budget.
test.describe.configure({ timeout: 120_000 });

test('the boot gate outcome reaches settings, and the notice matches it', async ({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome }) => {
  // Pending home content would itself force confinement on (sandbox-init.ts homeTrustPending); admit the seed so boot reflects the settings alone.
  const { app, mainWindow } = await admitFixturePlugins({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome });
  try {
    // The seeded plugin must survive default-on confinement; an absent plugin must not be hidden behind otherwise healthy host-status rendering.
    expect((await mainWindow.evaluate(() => window.aveApi.getRuntimeCounts())).plugins).toBe(1);
    const settingsPage = await openInlineSettings(app, mainWindow, 'permissions');

    const readCapability = (): Promise<SandboxCapabilityInfo> => settingsPage.evaluate(
      () => window.ave.permission.sandboxCapability(),
    );
    let capability = await readCapability();
    if (capability.windowsSubstrate) {
      // The interim host route is a readiness check. Wait for the renderer's
      // actual update before comparing the settled shell plan with its badge.
      const substrate = settingsPage.getByTestId('os-sandbox-windows-substrate');
      await expect(substrate).toHaveAttribute('data-mxc', /^(available|unavailable)$/, { timeout: 30_000 });
      if (capability.windowsSubstrate.mxc.state === 'checking') capability = await readCapability();
      if (!capability.windowsSubstrate || capability.windowsSubstrate.mxc.state === 'checking') throw new Error('Missing settled shell capability');
      await expect(substrate).toHaveAttribute('data-shells', capability.windowsSubstrate.shells);
    }

    // The gate always runs at boot, so absence here means a broken link in the chain; not "the sandbox is
    // off". `null` is reserved for hosts that never ran sandbox init, which the real main process always does.
    expect(capability.boot).toBeTruthy();
    const boot = capability.boot!;
    expect(GATE_ACTIONS).toContain(boot.action);
    expect(boot.reason.length).toBeGreaterThan(0);
    expect(['explicit-env', 'default-settings', 'off']).toContain(boot.onSignal);
    expect(Array.isArray(boot.causes)).toBe(true);
    // Raw dependency messages can carry local paths; they stay in the main log.
    expect(boot).not.toHaveProperty('dependencyErrors');
    // `abort` throws out of boot, so a running app can never report it.
    expect(boot.action).not.toBe('abort');

    const notice = settingsPage.getByTestId('os-sandbox-boot-degraded');
    if (boot.action === 'degrade') {
      await expect(notice).toBeVisible();
      // Setup failures show localized repair guidance; the raw dependency output never reaches the renderer, only its classified causes.
      if (boot.causes.length > 0) {
        await expect(settingsPage.getByTestId('os-sandbox-boot-degraded-detail')).toBeVisible();
      }
    } else {
      // The startup-failure notice is separate from the persistent shell status.
      await expect(notice).toHaveCount(0);
    }

    expect(capability.shellExecutionPlan).toBeTruthy();
    const sandboxed = capability.shellExecutionPlan!.sandboxed;
    const settingsStatus = settingsPage.locator('[data-settings-section="permissions-os-sandbox"] [data-testid="sandbox-off-status"]');
    if (sandboxed) {
      await expect(settingsStatus).toHaveCount(0);
    } else {
      await expect(settingsStatus).toBeVisible();
      await expect(settingsStatus.locator('button')).toHaveCount(0);
    }

    await (sandboxed ? settingsPage.getByTestId('os-sandbox-potential-reason') : settingsStatus).scrollIntoViewIfNeeded();
    await settingsPage.screenshot({ path: test.info().outputPath('sandbox-settings.png') });

    await closeInlineSettings(app, settingsPage);
    const chatStatus = mainWindow.locator('[data-testid="iab-sandbox-row"] [data-testid="sandbox-off-status"]').first();
    if (sandboxed) {
      await expect(chatStatus).toHaveCount(0);
    } else {
      await expect(chatStatus).toBeVisible();
      await expect(chatStatus.locator('button')).toHaveCount(0);
    }
    await mainWindow.screenshot({ path: test.info().outputPath('sandbox-chat-status.png') });
  } finally {
    await quitElectron(app);
  }
});


test.describe('persistent sandbox-off status', () => {
  const launchEnv = { AVE_SANDBOX_ENABLED: "" };
  test.use({ seedOsToolSandbox: false, launchEnv });

  test('keeps the saved off reason visible in chat and Settings', async ({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome, t }) => {
    // The seeded registry is pending home content, which forces confinement on whatever the saved setting says; admit it first.
    const { app, mainWindow } = await admitFixturePlugins({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome }, launchEnv);
    try {
      const capability = await mainWindow.evaluate(() => window.ave.permission.sandboxCapability());
      expect(capability.shellExecutionPlan?.sandboxed).toBe(false);
      expect(capability.shellExecutionPlan?.fallbackReason).toBe('disabled-by-setting');
      const label = t('sandboxStatus.off');
      const reason = t('sandboxStatus.disabled');

      const chatStatus = mainWindow.locator('[data-testid="iab-sandbox-row"] [data-testid="sandbox-off-status"]').first();
      await expect(chatStatus).toHaveText(label);
      expect(await chatStatus.getAttribute('aria-description')).toContain(reason);
      await expect(chatStatus).toBeVisible();
      await expect(chatStatus.locator('button')).toHaveCount(0);
      await mainWindow.screenshot({ path: test.info().outputPath('sandbox-off-chat.png') });

      const settingsPage = await openInlineSettings(app, mainWindow, 'permissions');
      const settingsStatus = settingsPage.locator('[data-settings-section="permissions-os-sandbox"] [data-testid="sandbox-off-status"]');
      await expect(settingsStatus).toHaveText(label);
      expect(await settingsStatus.getAttribute('aria-description')).toContain(reason);
      await expect(settingsStatus.locator('button')).toHaveCount(0);
      await settingsStatus.scrollIntoViewIfNeeded();
      await settingsPage.screenshot({ path: test.info().outputPath('sandbox-off-settings.png') });
      await closeInlineSettings(app, settingsPage);
      await expect(chatStatus).toBeVisible();
    } finally {
      await quitElectron(app);
    }
  });
});
