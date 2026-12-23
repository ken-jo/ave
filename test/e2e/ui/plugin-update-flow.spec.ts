import { sendRendererEvent } from "./renderer-events.js";
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';
import { closeInlineSettings, forceWideMainWindow } from './inline-settings.js';
import type { ElectronApplication, Page } from 'playwright';
import { liveByTestId } from './live-locator.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN_ENTRY = resolve(HERE, '../../..', 'dist/src/main/main.js');

// Update controls open authority review; opening review must not install.
// Seed main-process update state for network-free coverage.

type PackageUpdate = {
  key: { sourceId: string; kind: 'plugin' | 'skill' | 'agent' | 'mcp'; name: string };
  displayName: string;
  from: string;
  to: string;
  state: 'automatic' | 'waiting' | 'needs-review' | 'manual' | 'failed' | 'applied' | 'applied-not-running' | 'approval-pending';
};

const meeting: PackageUpdate = {
  key: { sourceId: 'ave', kind: 'plugin', name: 'meeting' },
  displayName: 'Meeting',
  from: '1.0.0',
  to: '1.1.0',
  state: 'manual',
};
const proofread: PackageUpdate = {
  key: { sourceId: 'ave', kind: 'skill', name: 'proofread' },
  displayName: 'Proofread',
  from: '0.2.0',
  to: '0.3.0',
  state: 'manual',
};

async function injectUpdatesAvailable(app: ElectronApplication, page: Page, updates: PackageUpdate[]): Promise<void> {
  await sendRendererEvent(app, page, 'marketplace:updates-available', updates);
}

/** The updates' row in the title band's status indicator, whose list this opens. */
async function updateRow(page: Page) {
  const popover = page.getByTestId('toolbar-status-indicator-popover');
  if (!(await popover.isVisible())) await page.getByTestId('toolbar-status-indicator').click({ timeout: 10_000 });
  await expect(popover).toBeVisible();
  return popover.locator('[data-status="extension-updates"]');
}

test.skip(!existsSync(MAIN_ENTRY), 'dist/src/main/main.js not built; run bun run build first');

test.describe('update status → review (design §15.6)', () => {
  test('several updates open the Installed view, and nothing installs from the band', async ({ app, mainWindow }) => {
    await injectUpdatesAvailable(app, mainWindow, [meeting, proofread]);
    await expect(await updateRow(mainWindow)).toBeVisible({ timeout: 10_000 });
    await expect(await updateRow(mainWindow)).toContainText(/Meeting → 1\.1\.0/);
    await expect(await updateRow(mainWindow)).toContainText(/Proofread → 0\.3\.0/);

    await forceWideMainWindow(app, mainWindow);
    await (await updateRow(mainWindow)).getByTestId('marketplace-update-action').click();

    await expect(mainWindow.getByTestId('git-marketplace')).toBeVisible({ timeout: 15_000 });
    await expect(mainWindow.getByTestId('git-marketplace:installed')).toHaveAttribute('aria-selected', 'true');
    await expect(liveByTestId(mainWindow, 'git-marketplace:sheet')).toHaveCount(0);
    // Opening review does not install or clear the update indicator.
    await expect(await updateRow(mainWindow)).toBeVisible();

    await closeInlineSettings(app, mainWindow);
  });

  test('one update opens its package sheet', async ({ app, mainWindow }) => {
    await injectUpdatesAvailable(app, mainWindow, [meeting]);
    await expect(await updateRow(mainWindow)).toBeVisible({ timeout: 10_000 });

    await forceWideMainWindow(app, mainWindow);
    await (await updateRow(mainWindow)).getByTestId('marketplace-update-action').click();

    await expect(liveByTestId(mainWindow, 'git-marketplace:sheet')).toBeVisible({ timeout: 15_000 });
    await mainWindow.getByTestId('git-marketplace:sheet:close').click();
    await closeInlineSettings(app, mainWindow);
  });

  test('counts only the updates that need the user (design §18.7.5)', async ({ app, mainWindow }) => {
    await injectUpdatesAvailable(app, mainWindow, [meeting, { ...proofread, state: 'applied' }]);
    await expect(await updateRow(mainWindow)).toBeVisible({ timeout: 10_000 });
    await expect(await updateRow(mainWindow)).toContainText(/Meeting → 1\.1\.0/);
    await expect(await updateRow(mainWindow)).not.toContainText(/Proofread/);

    await injectUpdatesAvailable(app, mainWindow, [{ ...meeting, state: 'waiting' }, { ...proofread, state: 'automatic' }]);
    await expect(await updateRow(mainWindow)).toHaveCount(0);
  });

  test('skip removes the row and records the skipped versions', async ({ app, mainWindow }) => {
    await injectUpdatesAvailable(app, mainWindow, [meeting, proofread]);
    await expect(await updateRow(mainWindow)).toBeVisible({ timeout: 10_000 });

    await (await updateRow(mainWindow)).getByTestId('marketplace-update-skip').click();
    await expect(await updateRow(mainWindow)).toHaveCount(0);

    await expect
      .poll(async () =>
        mainWindow.evaluate(async () => {
          const api = (window as unknown as { aveApi: { getSettings: () => Promise<unknown> } }).aveApi;
          const settings = (await api.getSettings()) as { marketplace?: { skippedPluginUpdates?: unknown } };
          return settings.marketplace?.skippedPluginUpdates;
        }),
      )
      .toEqual({ meeting: '1.1.0', 'skill:proofread': '0.3.0' });

    await injectUpdatesAvailable(app, mainWindow, [meeting]);
    await expect(await updateRow(mainWindow)).toHaveCount(0);
    await injectUpdatesAvailable(app, mainWindow, [{ ...meeting, to: '1.2.0' }]);
    await expect(await updateRow(mainWindow)).toBeVisible();
  });
});
