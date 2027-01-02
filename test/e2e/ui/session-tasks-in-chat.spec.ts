import { sendRendererEvent } from "./renderer-events.js";
// Inject a session-owned task update and verify the panel belongs inside chat rather than an overlay.
import { test, expect } from './fixtures.js';
import type { Page } from '@playwright/test';
import { CHANNELS } from '../../../src/contract/app-contract.js';
import type { ShellTask } from '../../../src/shared/shell-tasks.js';

async function currentSessionId(mainWindow: Page): Promise<string> {
  return mainWindow.evaluate(async () => {
    const api = (window as unknown as {
      aveApi?: {
        chatSessions?: (opts?: { kind?: string }) => Promise<{ current?: string }>;
      };
    }).aveApi;
    if (typeof api?.chatSessions !== 'function') {
      throw new Error('window.aveApi.chatSessions unavailable');
    }
    const listed = await api.chatSessions({ kind: 'main' });
    if (typeof listed.current !== 'string' || listed.current.length === 0) {
      throw new Error('current chat session id unavailable');
    }
    return listed.current;
  });
}

test('session-tasks-panel is NOT present when no tasks exist', async ({ mainWindow }) => {
  const panel = mainWindow.locator('[data-testid="session-tasks-panel"]');
  const visible = await panel.isVisible().catch(() => false);
  expect(visible).toBe(false);
});

test('session-tasks-panel appears inside ChatView after session-tasks:changed event', async ({ app, mainWindow }) => {
  const sessionId = await currentSessionId(mainWindow);
  const send = mainWindow.getByTestId("composer-frame").getByTestId("composer-send-button");
  const sendBefore = await send.boundingBox();
  expect(sendBefore).not.toBeNull();
  const item = { id: 'e2e-1', content: 'E2E: Write the fix', status: 'in_progress' };
  await sendRendererEvent(app, mainWindow, 'ave:session-tasks:changed', { sessionId, items: [item] });

  const panel = mainWindow.locator('[data-testid="session-tasks-panel"]');
  const found = await panel
    .waitFor({ state: 'visible', timeout: 8_000 })
    .then(() => true)
    .catch(() => false);

  expect(
    found,
    'session-tasks-panel must appear inside ChatView after session-tasks:changed; ' +
    'check that SessionTasksPanel is mounted in ChatView.tsx and that the IPC bridge fires',
  ).toBe(true);

  await expect(panel).toBeVisible();
  expect(await send.boundingBox()).toEqual(sendBefore);

  const collapsedActive = mainWindow.locator('[data-testid="session-tasks-collapsed-active"]');
  await expect(collapsedActive).toBeVisible();

  await panel.click();
  const activeRow = mainWindow.locator('[data-testid="session-tasks-active-row"]');
  await expect(activeRow).toBeVisible();

  const geometry = await mainWindow.evaluate(() => {
    const row = document.querySelector<HTMLElement>('[data-testid="iab-status-row"]');
    const usage = document.querySelector<HTMLElement>('[data-testid="input-action-bar"] [data-testid="iab-status-ring"]');
    const frame = document.querySelector<HTMLElement>('[data-testid="composer-frame"]');
    const chip = document.querySelector<HTMLElement>('[data-testid="session-tasks-panel"]');
    const permission = row?.querySelector<HTMLElement>('[data-testid="iab-status-permission"]');
    if (!row || !usage || !frame || !chip || !permission) return null;
    const f = frame.getBoundingClientRect();
    const c = chip.getBoundingClientRect();
    return {
      inRow: row.contains(chip),
      inFrame: frame.contains(row),
      chipRight: c.right,
      permissionLeft: permission.getBoundingClientRect().left,
      usageTop: usage.getBoundingClientRect().top,
      chipLeft: c.left,
      rowLeft: row.getBoundingClientRect().left,
      chipTop: c.top,
      frameTop: f.top,
      frameBottom: f.bottom,
    };
  });

  if (!geometry) throw new Error('Session tasks chip geometry must be measurable');
  expect(geometry.inRow).toBe(true);
  // The context ring is a readout in the action row, inside the frame.
  expect(geometry.usageTop).toBeGreaterThanOrEqual(geometry.frameTop);
  expect(geometry.usageTop).toBeLessThan(geometry.frameBottom);
  expect(geometry.chipLeft).toBeGreaterThanOrEqual(geometry.rowLeft);
  expect(geometry.inFrame).toBe(true);
  expect(geometry.chipRight).toBeLessThanOrEqual(geometry.permissionLeft);
  expect(geometry.chipTop).toBeGreaterThanOrEqual(geometry.frameTop);
  expect(geometry.chipTop).toBeLessThan(geometry.frameBottom);
});

test('the running shell count in the composer opens this session’s commands and output in one click', async ({ app, mainWindow, t }, testInfo) => {
  const sessionId = await currentSessionId(mainWindow);
  const task: ShellTask = {
    shellId: 'fixture-shell', command: 'fixture command', status: 'running', startedAt: new Date().toISOString(),
    backgrounded: true, canBackground: false, canStop: true, hasOutput: true, output: '', outputTruncated: false,
  };
  // Supply the process snapshot at the IPC boundary. The real composer must request output for the right session and task.
  await app.evaluate(({ ipcMain }, { channel, sessionId, task }) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, _group, session, outputFor) => session === sessionId
      ? [{ ...task, output: outputFor === task.shellId ? 'fixture output' : '' }]
      : []);
  }, { channel: CHANNELS.chat.listShellTasks, sessionId, task });
  // The count stands in the action row, in a place kept for it, so the box does not move when a command starts.
  const bottom = mainWindow.getByTestId('iab-sandbox-row');
  const button = mainWindow.getByTestId('composer-frame').getByTestId('iab-shell-tasks-slot').getByTestId('composer-shell-tasks-button');
  await expect(button).toHaveAccessibleName(t('shellTasks.title'));
  await expect(button).toContainText('1');
  await expect(bottom.getByTestId('token-progress-ring')).toHaveCount(0);
  await expect(mainWindow.getByTestId('composer-frame').getByTestId('token-progress-ring')).toBeVisible();
  await button.click();
  const panel = mainWindow.getByTestId('composer-shell-tasks-popover');
  const row = panel.getByRole('listitem').filter({ hasText: task.command });
  await expect(row).toBeVisible();
  await row.getByText(t('shellTasks.output'), { exact: true }).click();
  await expect(row.locator('pre')).toHaveText('fixture output');
  await mainWindow.screenshot({ path: testInfo.outputPath('composer-shell-tasks.png') });
  await panel.press('Escape');
  await expect(panel).toBeHidden();
  await expect(button).toBeFocused();
});

test('session-tasks-panel drops transient header badges and dismisses at completion', async ({ app, mainWindow }) => {
  const sessionId = await currentSessionId(mainWindow);
  const emitTasks = async (items: Array<{ id: string; content: string; status: string }>) => {
    await sendRendererEvent(app, mainWindow, 'ave:session-tasks:changed', { sessionId, items });
  };

  await emitTasks([{ id: 'fresh-1', content: 'fresh step', status: 'pending' }]);
  const panel = mainWindow.locator('[data-testid="session-tasks-panel"]');
  await expect(panel).toBeVisible();
  await expect(mainWindow.locator('[data-testid="session-tasks-dismiss"]')).toHaveCount(0);

  await emitTasks([
    { id: 'fresh-1', content: 'fresh step', status: 'pending' },
    { id: 'fresh-2', content: 'added step', status: 'pending' },
  ]);
  await expect(mainWindow.locator('[data-testid="session-tasks-dismiss"]')).toHaveCount(0);

  await emitTasks([
    { id: 'fresh-1', content: 'fresh step', status: 'completed' },
    { id: 'fresh-2', content: 'added step', status: 'completed' },
  ]);
  await panel.click();
  const dismiss = mainWindow.locator('[data-testid="session-tasks-dismiss"]');
  await expect(dismiss).toBeVisible();

  // Clear through the host event path so disappearance cannot be a local hide.
  await dismiss.click();
  await expect(panel).toHaveCount(0);

  await emitTasks([{ id: 'next-1', content: 'next topic step', status: 'pending' }]);
  await expect(panel).toBeVisible();
});
