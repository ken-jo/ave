import { withPageWindow } from "./renderer-events.js";
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { setWindowSize } from "./seeded-electron.js";
import { waitForApprovalArming } from "./approval-keyboard.js";
import { liveByTestId } from './live-locator.js';

type DockPlacement = 'above-composer' | 'over-composer';

/** The decision buttons a card keeps topmost at their own centres in either placement. */
const DECISION_BUTTON_IDS = ['deny-button', 'allow-session-button', 'approve-button'];

/** A pending card stacks above its composer, which stays visible and focusable, or covers it in a pane too short for both.
 * The fixture fixes which one; either way the card's own decision buttons are on top and its composer cannot sit above it. */
async function expectDockOverComposerContract(dock: Locator, composerDock: Locator, expected: DockPlacement): Promise<void> {
  await expect(dock).toHaveAttribute('data-approval-dock-placement', expected);
  if (expected === 'over-composer') {
    await expect(composerDock).toHaveAttribute('inert', '');
    await expect(composerDock).toHaveAttribute('aria-hidden', 'true');
  } else {
    await expect(composerDock).not.toHaveAttribute('inert', '');
    await expect(composerDock).not.toHaveAttribute('aria-hidden', 'true');
  }
  const composerHandle = await composerDock.elementHandle();
  await expect.poll(() => dock.evaluate((element, { stacked, ids, composerDock }) => {
    const root = element as HTMLElement;
    const composerPlacement = composerDock as HTMLElement | null;
    const input = composerPlacement?.querySelector<HTMLElement>('[data-testid="composer-input-bar"]');
    if (!composerPlacement || !input) return 'missing composer';
    for (const id of ids) {
      const button = root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!button) return `missing ${id}`;
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit === null || !(hit === button || button.contains(hit))) return `${id} covered`;
    }
    const dockRect = root.getBoundingClientRect();
    const composerRect = composerPlacement.getBoundingClientRect();
    if (!stacked) return dockRect.bottom > composerRect.top ? 'ok' : 'covering card leaves the composer uncovered';
    if (dockRect.bottom > composerRect.top + 1) return 'card overlaps composer';
    // The input bar's centre may sit under the composer's own question overlay; it must not sit under an approval card.
    const inputRect = input.getBoundingClientRect();
    const composerHit = document.elementFromPoint(inputRect.left + inputRect.width / 2, inputRect.top + inputRect.height / 2);
    if (composerHit === null || !composerPlacement.contains(composerHit)) return 'composer covered';
    return composerHit.closest('[data-testid="approval-dock"]') === null ? 'ok' : 'composer covered by a card';
  }, { stacked: expected === 'above-composer', ids: DECISION_BUTTON_IDS, composerDock: composerHandle })).toBe('ok');
}

/** Waits past the question card's scheduled focus frame, then reports whether focus is still inside `dock`. */
async function focusStaysInDockAfterFrames(dock: Locator): Promise<boolean> {
  return dock.evaluate(async (element) => {
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    for (let index = 0; index < 4; index += 1) await frame();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return element.contains(document.activeElement);
  });
}

// Geometry coverage needs no seeded plugin.
test.use({ seedViewFixturePlugin: false });

async function currentSessionId(mainWindow: Page): Promise<string> {
  return mainWindow.evaluate(async () => {
    const api = (window as unknown as {
      aveApi?: { chatSessions?: (opts?: { kind?: string }) => Promise<{ current?: string }> };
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

test('approval cards return from a browser surface without an in-app notification', async ({ app, mainWindow }, testInfo) => {
  const sessionId = await currentSessionId(mainWindow);
  await mainWindow.getByTestId('sidebar-web').click();
  const browser = mainWindow.locator('[data-surface-kind="browser"]');
  await expect(browser).toBeVisible();
  // Target the page's own native window; background rendering does not imply OS visibility.
  await withPageWindow(app, mainWindow,(win, sid) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-notice-e2e', sessionId: sid, category: 'tool', kind: 'tool',
      toolName: 'write_file', toolCategory: 'write', source: 'builtin', trustOrigin: 'user-keyboard',
      args: { path: '/workspace/views.c4' }, reason: 'User confirmation required (category: write, trust: high)',
      createdAt: Date.now(), requireExplicit: false,
    });
    win.webContents.send('ave:notification:toast', {
      id: 'main:approval-notice-e2e', createdAt: Date.now(),
      kind: 'approval', title: 'Approval needed', body: 'Write views.c4 · Conversation: Set up diagrams',
      contextRef: { approvalId: 'approval-notice-e2e', sessionId: sid },
    });
  }, sessionId);
  await expect(mainWindow.getByRole('button', { name: /Return to conversation|대화로 돌아가기/ })).toBeVisible();
  await mainWindow.screenshot({ path: testInfo.outputPath('covered-approval.png') });
  await expect(mainWindow.getByTestId('status-toast')).toHaveCount(0);
  await mainWindow.getByTestId('notification-bell').click();
  await expect(mainWindow.getByTestId('notification-history-row').filter({ hasText: 'Approval needed' })).toHaveCount(0);
  await mainWindow.keyboard.press('Escape');
  await mainWindow.getByRole('button', { name: /Return to conversation|대화로 돌아가기/ }).click();
  await expect(browser).not.toBeVisible();
  const panel = mainWindow.getByTestId('tool-approval-panel');
  await expect(panel).toHaveAttribute('data-approval-request-id', 'approval-notice-e2e');
  await expect(panel).toBeFocused();
  await mainWindow.screenshot({ path: testInfo.outputPath('conversation-approval.png') });
});

// Inject a real main-to-renderer request to verify route-independent approval without an ambient tool run.
test('approval dock floats over the route without changing its layout', async ({
  app,
  mainWindow,
}) => {
  // Session ownership determines composer blocking and focus; sessionless requests belong in the lane.
  const sessionId = await currentSessionId(mainWindow);
  await setWindowSize(app, 460, 841, mainWindow);

  // At 460px a sidebar nobody chose a state for folds to the rail once the width is measured; wait for that, then unfold it
  // as the user would, so the read cannot race the fold.
  const sidebarToggle = liveByTestId(mainWindow, 'sidebar-collapse-toggle');
  await expect(sidebarToggle).toHaveAttribute('aria-pressed', 'false');
  await sidebarToggle.click();
  await expect(sidebarToggle).toHaveAttribute('aria-pressed', 'true');

  const openWorkBoard = async () => {
    await mainWindow.getByTestId('toolbar-work-board').click();
  };
  await openWorkBoard();
  const workBoardPanel = mainWindow.getByTestId('work-board-panel');
  await expect(workBoardPanel).toBeVisible();
  // The sidebar's unfold animates the route's left edge; measure only once two frames in a row agree.
  const routeBefore = await workBoardPanel.evaluate(async (element) => {
    const read = () => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    };
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    let previous = read();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await frame();
      const current = read();
      if (JSON.stringify(current) === JSON.stringify(previous)) return current;
      previous = current;
    }
    throw new Error('work-board-panel never settled');
  });

  // Release sidebar focus before checking card autofocus; another surface must keep its caret.
  await mainWindow.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });

  await withPageWindow(app, mainWindow,(win, sid) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-dock-e2e',
      sessionId: sid,
      category: 'tool',
      kind: 'tool',
      toolName: `read_file_${'long_identity_'.repeat(16)}`,
      toolCategory: 'read',
      source: 'builtin',
      trustOrigin: 'user-keyboard',
      args: { path: 'C:\\workspace\\approval-dock-e2e.txt' },
      reason: 'deterministic approval dock e2e fixture',
      createdAt: Date.now(),
      requireExplicit: false,
    });
  }, sessionId);

  const dock = mainWindow.getByTestId(TEST_IDS.approvalDock).first();
  const panel = dock.getByTestId('tool-approval-panel');
  await expect(dock).toBeVisible();
  await expect(dock).toHaveAttribute('role', 'region');
  await expect(dock).not.toHaveAttribute('aria-modal', 'true');
  await expect(dock.locator('[role="dialog"], [role="alertdialog"]')).toHaveCount(0);
  expect(await mainWindow.locator('body').getAttribute('data-scroll-locked')).toBeNull();
  expect(await mainWindow.locator('main').getAttribute('inert')).toBeNull();
  await expect(mainWindow.locator('main')).not.toHaveAttribute('aria-hidden', 'true');

  const geometry = await dock.evaluate((element) => {
    const root = element as HTMLElement;
    const canvas = root.closest<HTMLElement>('[data-testid="route-canvas"]');
    const panel = root.querySelector<HTMLElement>('[data-testid="tool-approval-panel"]');
    const body = root.querySelector<HTMLElement>('[data-testid="tool-approval-card"] > section');
    const actions = root.querySelector<HTMLElement>('[data-testid="approval-decision-actions"]');
    const sidebar = document.querySelector<HTMLElement>('[data-testid="primary-sidebar"]');
    const rect = root.getBoundingClientRect();
    const canvasRect = canvas?.getBoundingClientRect();
    const sidebarRect = sidebar?.getBoundingClientRect();
    return {
      position: getComputedStyle(root).position,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      viewportWidth: window.innerWidth,
      canvasLeft: canvasRect?.left ?? -1,
      canvasRight: canvasRect?.right ?? -1,
      canvasBottom: canvasRect?.bottom ?? -1,
      sidebarRight: sidebarRect?.right ?? -1,
      dockClientWidth: root.clientWidth,
      dockScrollWidth: root.scrollWidth,
      panelClientWidth: panel?.clientWidth ?? -1,
      panelScrollWidth: panel?.scrollWidth ?? -1,
      bodyOffsetWidth: body?.offsetWidth ?? -1,
      bodyClientWidth: body?.clientWidth ?? -1,
      bodyScrollWidth: body?.scrollWidth ?? -1,
      bodyClientHeight: body?.clientHeight ?? -1,
      bodyScrollHeight: body?.scrollHeight ?? -1,
      bodyScrollbarGutter: body ? getComputedStyle(body).scrollbarGutter : null,
      actionsClientWidth: actions?.clientWidth ?? -1,
      actionsScrollWidth: actions?.scrollWidth ?? -1,
    };
  });
  expect(geometry.position).toBe('absolute');
  expect(geometry.left).toBeGreaterThanOrEqual(geometry.canvasLeft + 8);
  expect(geometry.left).toBeGreaterThanOrEqual(geometry.sidebarRight + 8);
  expect(geometry.right).toBeLessThanOrEqual(geometry.canvasRight - 8);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.canvasBottom - 8);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.dockScrollWidth).toBeLessThanOrEqual(geometry.dockClientWidth);
  expect(geometry.panelScrollWidth).toBeLessThanOrEqual(geometry.panelClientWidth);
  expect(geometry.bodyScrollbarGutter).toBe('auto');
  expect(geometry.bodyScrollWidth).toBeLessThanOrEqual(geometry.bodyClientWidth);
  if (geometry.bodyScrollHeight <= geometry.bodyClientHeight) {
    expect(geometry.bodyOffsetWidth - geometry.bodyClientWidth).toBeLessThanOrEqual(2);
  }
  expect(geometry.actionsClientWidth).toBeGreaterThan(0);
  expect(geometry.actionsScrollWidth).toBeLessThanOrEqual(geometry.actionsClientWidth);

  const approve = dock.getByTestId(TEST_IDS.approveButton);
  const deny = dock.getByTestId(TEST_IDS.denyButton);
  const allowAlways = dock.getByTestId(TEST_IDS.allowSessionButton);
  await expect(approve).toBeVisible();
  await expect(deny).toBeVisible();
  await expect(allowAlways).toBeVisible();
  await expect(allowAlways).toBeEnabled();
  await expect(panel).toBeFocused();
  await expect(dock.locator('input, textarea, [contenteditable="true"], [role="textbox"]'))
    .toHaveCount(0);
  // The tool id is a technical detail: it stays inside the closed review details.
  await expect(dock.getByTestId('approval-tool-identity')).toBeHidden();
  await expect(dock.getByTestId('approval-tool-identity')).toContainText('read_file');
  await expect(dock.getByTestId('approval-impact-summary')).toBeVisible();
  const reviewDetails = dock.getByTestId(TEST_IDS.approvalReviewDetails);
  const reviewSummary = reviewDetails.locator('summary');
  await expect(reviewDetails).not.toHaveAttribute('open', '');
  await expect(reviewSummary.getByText(/Review details|검토 상세/)).toBeVisible();
  await expect(reviewSummary.getByText(/Click to expand|펼쳐서 확인/)).toBeVisible();
  // Always deny lives in the Deny dropdown of the shared decision row (owner 2026-10-25, unified approval card).
  await expect(dock.getByTestId("approval-deny-menu")).toBeVisible();
  await expect(dock.getByTestId("approval-allow-menu")).toBeVisible();

  // Narrow cards must contain long translated action labels.
  const translatedControlOverflow = await dock.evaluate((element) => {
    const root = element as HTMLElement;
    const replacements = new Map<string, string>([
      ['deny-button', 'Ablehnen'],
      ['allow-session-button', 'Für diese Sitzung dauerhaft zulassen'],
      ['approve-button', 'Nur dieses eine Mal zulassen'],
    ]);
    for (const [testId, label] of replacements) {
      const control = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      if (control) control.textContent = label;
    }
    const actions = root.querySelector<HTMLElement>('[data-testid="approval-decision-actions"]');
    const controls = [...replacements.keys()]
      .map((testId) => root.querySelector<HTMLElement>(`[data-testid="${testId}"]`))
      .filter((control): control is HTMLElement => control !== null);
    return {
      rootFits: root.scrollWidth <= root.clientWidth,
      actionsFit: Boolean(actions && actions.scrollWidth <= actions.clientWidth),
      controlsFit: controls.every((control) => control.scrollWidth <= control.clientWidth),
    };
  });
  expect(translatedControlOverflow).toEqual({
    rootFits: true,
    actionsFit: true,
    controlsFit: true,
  });

  const routeAfter = await workBoardPanel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });
  expect(routeAfter.left).toBeCloseTo(routeBefore.left, 0);
  expect(routeAfter.top).toBeCloseTo(routeBefore.top, 0);
  expect(routeAfter.width).toBeCloseTo(routeBefore.width, 0);
  expect(routeAfter.height).toBeCloseTo(routeBefore.height, 0);

  // History navigation must remain interactive while the floating card stays mounted.
  await mainWindow.getByTestId(TEST_IDS.viewPathBack).click();
  await expect(workBoardPanel).toBeHidden();
  const composerDock = mainWindow.locator('[data-composer-placement]').first();
  const composerInput = mainWindow.getByTestId(TEST_IDS.composerInputBar).first();
  await expect(composerDock).toBeVisible();
  await expect(composerInput).toBeVisible();
  // An 841px window leaves room for the card above the composer.
  await expectDockOverComposerContract(dock, composerDock, 'above-composer');
  await expect(dock).toBeVisible();
  // The composer stays usable for drafting, but neither Enter nor the send-now shortcut sends while the card waits: the draft
  // stays put and no user message reaches the conversation.
  const userMessages = mainWindow.getByTestId('user-message-bubble');
  const userMessagesBefore = await userMessages.count();
  const composerTextarea = composerDock.getByTestId(TEST_IDS.composerTextarea);
  await composerTextarea.click();
  await composerTextarea.fill('drafted while the card waits');
  await composerTextarea.press('Enter');
  await composerTextarea.press('ControlOrMeta+Enter');
  await expect(composerTextarea).toHaveValue('drafted while the card waits');
  await expect(composerDock.getByTestId('composer-send-button')).toBeDisabled();
  await expect(userMessages).toHaveCount(userMessagesBefore);
  await expect(dock).toBeVisible();
  await expect(panel).toHaveAttribute('data-approval-request-id', 'approval-dock-e2e');
  await composerTextarea.fill('');
  await panel.focus();
  await expect(panel).toBeFocused();

  // Approval floats above the composer and takes precedence over simultaneous questions.
  await withPageWindow(app, mainWindow,(win, sid) => {
    win.webContents.send('ave:ask-user-question:request', {
      id: 'approval-dock-question-overlap-e2e',
      sessionId: sid,
      createdAt: Date.now(),
      questions: [{
        question: 'Which report range should be used?',
        choices: ['Today', 'This week', 'This month'],
      }],
    });
  }, sessionId);
  const questionOverlay = mainWindow.getByTestId(TEST_IDS.questionOverlay);
  await expect(questionOverlay).toBeVisible();
  await expectDockOverComposerContract(dock, composerDock, 'above-composer');
  // The question does not pull keyboard focus while the card is pending, including after its scheduled focus frame.
  expect(await focusStaysInDockAfterFrames(dock)).toBe(true);
  await expect(questionOverlay.locator(":focus")).toHaveCount(0);
  await expect.poll(() => dock.evaluate((element) => {
    const root = element as HTMLElement;
    const question = document.querySelector<HTMLElement>('[data-testid="question-overlay"]');
    if (!question) return false;
    const dockRect = root.getBoundingClientRect();
    const questionRect = question.getBoundingClientRect();
    const overlapTop = Math.max(dockRect.top, questionRect.top);
    const overlapBottom = Math.min(dockRect.bottom, questionRect.bottom);
    // A card stacked above the composer may not overlap the question at all; nothing covers it then.
    if (overlapBottom - overlapTop <= 0) return true;
    const x = Math.max(dockRect.left, questionRect.left)
      + Math.min(dockRect.width, questionRect.width) / 2;
    const y = overlapTop + (overlapBottom - overlapTop) / 2;
    return document.elementFromPoint(x, y)?.closest('[data-testid="approval-dock"]') === root;
  })).toBe(true);

  // Resolving approval must focus the pending question rather than the obscured composer.
  await waitForApprovalArming();
  await approve.focus();
  await expect(approve).toBeFocused();
  await mainWindow.keyboard.press('Enter');
  await expect(dock).toHaveCount(0);
  const firstQuestionChoice = questionOverlay.getByRole('option').first();
  await expect(firstQuestionChoice).toBeFocused();
  await expect(composerDock).not.toHaveAttribute('inert', '');
  await expect(composerDock).not.toHaveAttribute('aria-hidden', 'true');

  await withPageWindow(app, mainWindow,(win, sid) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-dock-layout-continuation-e2e',
      sessionId: sid,
      category: 'tool',
      kind: 'tool',
      toolName: `read_file_${'long_identity_'.repeat(16)}`,
      toolCategory: 'read',
      source: 'builtin',
      trustOrigin: 'user-keyboard',
      args: { path: 'C:\\workspace\\approval-dock-layout-continuation-e2e.txt' },
      reason: 'deterministic approval dock continuation fixture',
      createdAt: Date.now(),
      requireExplicit: false,
    });
  }, sessionId);
  await expect(dock).toBeVisible();
  await expect(panel).toHaveAttribute('data-approval-request-id', 'approval-dock-layout-continuation-e2e');
  await expect(panel).toBeFocused();
  await expectDockOverComposerContract(dock, composerDock, 'above-composer');

  // At minimum height, scroll only the card body while header and decisions remain visible.
  await openWorkBoard();
  await expect(workBoardPanel).toBeVisible();
  await setWindowSize(app, 460, 640, mainWindow);
  await reviewSummary.click();
  await expect(reviewDetails).toHaveAttribute('open', '');
  const compactGeometry = await dock.evaluate((element) => {
    const root = element as HTMLElement;
    const header = root.querySelector<HTMLElement>(':scope > header');
    const card = root.querySelector<HTMLElement>('[data-testid="tool-approval-card"]');
    const body = card?.querySelector<HTMLElement>(':scope > section');
    const footer = card?.lastElementChild as HTMLElement | null;
    const rootRect = root.getBoundingClientRect();
    const headerRect = header?.getBoundingClientRect();
    const footerRect = footer?.getBoundingClientRect();
    return {
      height: rootRect.height,
      maxViewportHeight: window.innerHeight * 0.48,
      headerInside: (headerRect?.top ?? -1) >= rootRect.top - 1
        && (headerRect?.bottom ?? Number.POSITIVE_INFINITY) <= rootRect.bottom + 1,
      footerInside: (footerRect?.top ?? -1) >= rootRect.top - 1
        && (footerRect?.bottom ?? Number.POSITIVE_INFINITY) <= rootRect.bottom + 1,
      bodyClientHeight: body?.clientHeight ?? -1,
      bodyScrollHeight: body?.scrollHeight ?? -1,
      bodyClientWidth: body?.clientWidth ?? -1,
      bodyScrollWidth: body?.scrollWidth ?? -1,
      footerClientWidth: footer?.clientWidth ?? -1,
      footerScrollWidth: footer?.scrollWidth ?? -1,
    };
  });
  expect(compactGeometry.height).toBeLessThanOrEqual(compactGeometry.maxViewportHeight + 1);
  expect(compactGeometry.headerInside).toBe(true);
  expect(compactGeometry.footerInside).toBe(true);
  expect(compactGeometry.bodyClientHeight).toBeGreaterThan(0);
  expect(compactGeometry.bodyScrollHeight).toBeGreaterThan(compactGeometry.bodyClientHeight);
  expect(compactGeometry.bodyScrollWidth).toBeLessThanOrEqual(compactGeometry.bodyClientWidth);
  expect(compactGeometry.footerScrollWidth).toBeLessThanOrEqual(compactGeometry.footerClientWidth);
  const scrollBody = dock.locator('[data-testid="tool-approval-card"] > section').first();
  await scrollBody.evaluate((element) => {
    element.scrollTop = Math.min(48, element.scrollHeight - element.clientHeight);
  });
  await expect.poll(() => scrollBody.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(approve).toBeVisible();
  await expect(deny).toBeVisible();

  // Keys outside the dock must not decide approval.
  await waitForApprovalArming();
  const outside = mainWindow.getByTestId('toolbar-work-board');
  await outside.focus();
  await expect(outside).toBeFocused();
  await mainWindow.keyboard.press('d');
  await expect(dock).toBeVisible();

  await approve.focus();
  await expect(approve).toBeFocused();
  await mainWindow.keyboard.press('ArrowLeft');
  await expect(allowAlways).toBeFocused();
  await mainWindow.keyboard.press('ArrowLeft');
  await expect(deny).toBeFocused();
  await mainWindow.keyboard.press('ArrowRight');
  await expect(allowAlways).toBeFocused();
  await mainWindow.keyboard.press('ArrowRight');
  await expect(approve).toBeFocused();
  await mainWindow.keyboard.press('Enter');
  await expect(dock).toHaveCount(0);

  // Preserve native Space activation alongside directional focus movement.
  await withPageWindow(app, mainWindow,(win, sid) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-dock-space-e2e',
      sessionId: sid,
      category: 'tool',
      kind: 'tool',
      toolName: 'read_file_space_activation',
      toolCategory: 'read',
      source: 'builtin',
      trustOrigin: 'user-keyboard',
      args: { path: 'C:\\workspace\\approval-dock-space-e2e.txt' },
      reason: 'space activation fixture',
      createdAt: Date.now(),
      requireExplicit: false,
    });
  }, sessionId);
  await expect(dock).toBeVisible();
  await expect(panel).toHaveAttribute('data-approval-request-id', 'approval-dock-space-e2e');
  await expect(panel).toBeFocused();
  await waitForApprovalArming();
  await deny.focus();
  await expect(deny).toBeFocused();
  await mainWindow.keyboard.press('ArrowRight');
  await expect(allowAlways).toBeFocused();
  await mainWindow.keyboard.press('ArrowRight');
  await expect(approve).toBeFocused();
  await mainWindow.keyboard.press('Space');
  await expect(dock).toHaveCount(0);
});

test('an ask that names no conversation is a lane card that covers no composer', async ({
  app,
  mainWindow,
}) => {
  // Sessionless requests belong to the focused pane lane and must not block any composer.
  await setWindowSize(app, 460, 841, mainWindow);

  const composerDock = mainWindow.locator('[data-composer-placement]').first();
  await expect(composerDock).toBeVisible();

  await withPageWindow(app, mainWindow,(win) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-lane-unattributed-e2e',
      category: 'tool',
      kind: 'tool',
      toolName: `read_file_${'long_identity_'.repeat(16)}`,
      toolCategory: 'read',
      source: 'builtin',
      trustOrigin: 'user-keyboard',
      args: { path: 'C:\\workspace\\approval-lane-unattributed-e2e.txt' },
      reason: 'unattributed approval lane fixture',
      createdAt: Date.now(),
      requireExplicit: false,
    });
  });

  const lane = mainWindow.getByTestId('approval-lane-card');
  await expect(lane).toBeVisible();
  await expect(lane).toHaveAttribute('role', 'region');
  await expect(mainWindow.getByTestId(TEST_IDS.approvalDock)).toHaveCount(0);
  await expect(composerDock).not.toHaveAttribute('inert', '');
  await expect(composerDock).not.toHaveAttribute('aria-hidden', 'true');

  const geometry = await lane.evaluate((element) => {
    const root = element as HTMLElement;
    const canvas = root.closest<HTMLElement>('[data-testid="route-canvas"]');
    const rect = root.getBoundingClientRect();
    const canvasRect = canvas?.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      canvasLeft: canvasRect?.left ?? null,
      canvasRight: canvasRect?.right ?? null,
      clientWidth: root.clientWidth,
      scrollWidth: root.scrollWidth,
    };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
  if (geometry.canvasLeft !== null && geometry.canvasRight !== null) {
    expect(geometry.left).toBeGreaterThanOrEqual(geometry.canvasLeft);
    expect(geometry.right).toBeLessThanOrEqual(geometry.canvasRight + 1);
  }
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);

  await lane.getByTestId(TEST_IDS.denyButton).click();
  await expect(lane).toHaveCount(0);
});

test('a queued row waits while the card is pending: Send now stays disabled until the card is decided', async ({
  app,
  mainWindow,
}) => {
  const sessionId = await currentSessionId(mainWindow);
  await mainWindow.waitForFunction(
    () => typeof (window as unknown as { __ave_message_queue_store__?: { add?: unknown } })
      .__ave_message_queue_store__?.add === "function",
  );
  await withPageWindow(app, mainWindow, (win, sid) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-dock-queue-hold-e2e', sessionId: sid, category: 'tool', kind: 'tool',
      toolName: 'read_file', toolCategory: 'read', source: 'builtin', trustOrigin: 'user-keyboard',
      args: { path: '/workspace/approval-dock-queue-hold-e2e.txt' },
      reason: 'queued row hold fixture', createdAt: Date.now(), requireExplicit: false,
    });
  }, sessionId);
  const dock = mainWindow.getByTestId(TEST_IDS.approvalDock);
  await expect(dock).toBeVisible();
  const composerDock = mainWindow.locator('[data-composer-placement]').first();
  const userMessages = mainWindow.getByTestId('user-message-bubble');
  const userMessagesBefore = await userMessages.count();

  await mainWindow.evaluate(() => {
    (window as unknown as { __ave_message_queue_store__: { add: (text: string) => void } })
      .__ave_message_queue_store__.add('queued while the card waits');
  });
  const queuedRow = composerDock.getByTestId('message-queue-row');
  const sendNow = queuedRow.getByTestId('message-queue-row-send-now-button');
  const heldHint = composerDock.getByTestId('message-queue-held-by-approval');
  await expect(queuedRow).toHaveCount(1);
  await expect(heldHint).toHaveCount(1);
  await expect(sendNow).toBeDisabled();
  // A click that bypasses the disabled state still sends nothing.
  await sendNow.dispatchEvent('click');
  await expect(queuedRow).toHaveCount(1);
  await expect(userMessages).toHaveCount(userMessagesBefore);

  await dock.getByTestId(TEST_IDS.denyButton).click();
  await expect(dock).toHaveCount(0);
  // The decision releases the hold: the row is still queued and Send now is live again.
  await expect(queuedRow).toHaveCount(1);
  await expect(heldHint).toHaveCount(0);
  await expect(sendNow).toBeEnabled();
  await queuedRow.getByTestId('message-queue-row-remove-button').click();
  await expect(queuedRow).toHaveCount(0);
});

for (const { width, composerHeight, placement } of [
  { width: 450, composerHeight: 130, placement: 'above-composer' },
  { width: 390, composerHeight: 390, placement: 'over-composer' },
]) {
  test(`expanded approval Help keeps both decisions in the visible dock at ${width}px`, async ({ app, mainWindow }, testInfo) => {
    const sessionId = await currentSessionId(mainWindow);
    await setWindowSize(app, 1250, 776, mainWindow);
    const composer = mainWindow.locator('[data-composer-placement="bottom"]').first();
    await composer.evaluate((element, geometry) => {
      if (!(element instanceof HTMLElement) || !(element.offsetParent instanceof HTMLElement)) {
        throw new Error('Missing composer container');
      }
      Object.assign(element.offsetParent.style, { width: `${geometry.width}px`, height: '560px', flex: 'none' });
      element.style.height = `${geometry.composerHeight}px`;
      // The fixture stays in the background while exercising the attended renderer path.
      Object.defineProperty(document, 'hasFocus', { value: () => true });
    }, { width, composerHeight });

    const reason = 'Review the command before it runs. It lists the contents of the subdirectory in the current workspace. Confirm that this workspace and the target directory are the ones you intended.';
    await withPageWindow(app, mainWindow, (win, { sid, reason }) => {
      win.webContents.send('ave:approval:request', {
        id: 'approval-help-visible-decisions', sessionId: sid, category: 'tool', kind: 'tool',
        toolName: 'bash', toolCategory: 'shell', source: 'builtin', trustOrigin: 'user-keyboard',
        args: { command: 'ls -l sub' }, reason,
        createdAt: Date.now(), requireExplicit: false,
        reviewerVerdict: { level: 'medium', reason },
        shellRule: {
          dialect: 'bash', exactRule: 'Bash(ls -l sub)', denyRule: 'Bash(ls -l sub)', denyAllowed: true,
          projectCwd: '/workspace/long-project-folder/repo', projectRoot: '/workspace/long-project-folder/repo',
          sessionAllowed: true, persistentAllowed: true,
        },
      });
    }, { sid: sessionId, reason });

    const dock = mainWindow.getByTestId(TEST_IDS.approvalDock);
    const evidence = dock.locator('[data-testid="tool-approval-card"] > section');
    await expect(dock).toHaveAttribute('data-approval-dock-placement', placement);
    await expect(dock.getByTestId('approval-help-why')).toBeAttached();
    await expect(evidence).toHaveCSS('overflow-y', 'visible');
    const expectVisibleDecisions = async () => {
      await expect.poll(() => dock.evaluate((root, ids) => {
        const box = root.getBoundingClientRect();
        const left = Math.max(0, box.left + root.clientLeft);
        const top = Math.max(0, box.top + root.clientTop);
        const right = Math.min(innerWidth, box.left + root.clientLeft + root.clientWidth);
        const bottom = Math.min(innerHeight, box.top + root.clientTop + root.clientHeight);
        for (const id of ids) {
          const button = root.querySelector(`[data-testid="${id}"]`);
          if (!button) return `missing ${id}`;
          const rect = button.getBoundingClientRect();
          if (rect.left < left || rect.right > right || rect.top < top || rect.bottom > bottom) return `clipped ${id}`;
          if (!button.contains(document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2))) {
            return `covered ${id}`;
          }
        }
        return 'ok';
      }, [TEST_IDS.approveButton, TEST_IDS.denyButton])).toBe('ok');
    };
    await expectVisibleDecisions();
    await mainWindow.screenshot({ path: testInfo.outputPath('approval-help-open.png') });
    await dock.getByTestId('approval-help-toggle').click();
    await expect(evidence).toHaveCSS('overflow-y', 'auto');
    await expectVisibleDecisions();
  });
}

test('a short split pane keeps a lane approval above a covering shell dock whose footer scrolls, every decision on top', async ({
  app,
  mainWindow,
}) => {
  const sessionId = await currentSessionId(mainWindow);
  // A canvas under SINGLE_TILE_ENTER_WIDTH shows one tile at a time, and a 1200px window with the sidebar open sits right at
  // it, so work at 1440. Stack two rows while the window has room, split the top row in two so its pane is too narrow to
  // seat a lane card beside the dock, then shrink the window so each row sits at the pane height floor.
  await setWindowSize(app, 1440, 860, mainWindow);
  const panes = liveByTestId(mainWindow, 'pane');
  await liveByTestId(mainWindow, 'pane-split').first().click();
  await liveByTestId(mainWindow, 'pane-split-column').click();
  await expect(panes).toHaveCount(2);
  await panes.first().getByTestId('pane-split').click();
  await liveByTestId(mainWindow, 'pane-split-row').click();
  await expect(panes).toHaveCount(3);
  await setWindowSize(app, 1440, 612, mainWindow);

  // A shell ask with a long project root wraps its scope footer over several lines.
  const projectRoot = `/workspace/${'very-long-workspace-folder-name-that-wraps/'.repeat(6)}repo`;
  await withPageWindow(app, mainWindow, (win, input) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-dock-short-pane-e2e', sessionId: input.sid, category: 'tool', kind: 'tool',
      toolName: 'bash', toolCategory: 'shell', source: 'builtin', trustOrigin: 'user-keyboard',
      args: { command: 'ls -l sub' }, reason: 'short pane dock fixture', createdAt: Date.now(), requireExplicit: false,
      shellRule: {
        dialect: 'bash', exactRule: 'Bash(ls -l sub)', denyRule: 'Bash(ls -l sub)', denyAllowed: true,
        projectCwd: input.root, projectRoot: input.root, sessionAllowed: true, persistentAllowed: true,
      },
    });
  }, { sid: sessionId, root: projectRoot });
  const dock = mainWindow.getByTestId(TEST_IDS.approvalDock);
  await expect(dock).toBeVisible();
  const pane = mainWindow.getByTestId('pane').filter({ has: dock });
  const composerDock = pane.locator('[data-composer-placement]');
  // The wrapped footer leaves the decisions below the fold, so the full contract (every button on top) is checked after wheeling.
  await expect(dock).toHaveAttribute('data-approval-dock-placement', 'over-composer');
  await expect(composerDock).toHaveAttribute('inert', '');
  await expect(composerDock).toHaveAttribute('aria-hidden', 'true');

  // A sessionless ask joins the focused pane's lane, above the covering card.
  await pane.getByRole('heading').first().click();
  await withPageWindow(app, mainWindow, (win) => {
    win.webContents.send('ave:approval:request', {
      id: 'approval-lane-short-pane-e2e', category: 'tool', kind: 'tool',
      toolName: 'read_file', toolCategory: 'read', source: 'builtin', trustOrigin: 'user-keyboard',
      args: { path: '/workspace/approval-lane-short-pane-e2e.txt' },
      reason: 'short pane lane fixture', createdAt: Date.now(), requireExplicit: false,
    });
  });
  const laneCard = pane.getByTestId('approval-lane-card');
  await expect(laneCard).toBeVisible();
  await expect(dock).toHaveAttribute('data-approval-dock-placement', 'over-composer');
  await expect(composerDock).toHaveAttribute('inert', '');

  // The lane sits wholly above the dock, the dock's footer needs scrolling, and the command still reads in the evidence box
  // before anything scrolls.
  await expect.poll(() => mainWindow.evaluate(() => {
    const dockRoot = document.querySelector<HTMLElement>('[data-testid="approval-dock"]');
    const lane = document.querySelector<HTMLElement>('[data-testid="approval-lane-card"]');
    const body = dockRoot?.querySelector<HTMLElement>('[data-testid="tool-approval-card"] > section');
    const command = body?.querySelector<HTMLElement>('[data-testid="approval-action-primary"]');
    if (!dockRoot || !lane || !body || !command) return 'missing element';
    const dockRect = dockRoot.getBoundingClientRect();
    const laneRect = lane.getBoundingClientRect();
    if (laneRect.bottom > dockRect.top + 1) return `lane bottom ${laneRect.bottom} below dock top ${dockRect.top}`;
    if (dockRoot.scrollHeight <= dockRoot.clientHeight + 1) return 'dock footer fits without scrolling';
    if (body.clientHeight < 64) return `evidence viewport ${body.clientHeight}px`;
    const bodyRect = body.getBoundingClientRect();
    const commandRect = command.getBoundingClientRect();
    const visibleTop = Math.max(bodyRect.top, dockRect.top);
    const visibleBottom = Math.min(bodyRect.bottom, dockRect.bottom);
    if (commandRect.top < visibleTop - 1 || commandRect.bottom > visibleBottom + 1) return 'command clipped';
    const hit = document.elementFromPoint(commandRect.left + Math.min(commandRect.width, 8) / 2, commandRect.top + commandRect.height / 2);
    return hit !== null && command.contains(hit) ? 'ok' : 'command covered';
  })).toBe('ok');

  // Each card's decisions come into reach by wheeling over that card alone; past the evidence's end the wheel carries on to
  // the card's own scroll.
  for (const card of [dock, laneCard]) {
    const box = await card.boundingBox();
    if (box === null) throw new Error('approval card has no box');
    for (const id of DECISION_BUTTON_IDS) {
      const button = card.getByTestId(id);
      await expect(button).toHaveCount(1);
      await expect.poll(async () => {
        const onTop = await button.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return hit !== null && (hit === element || element.contains(hit));
        });
        if (!onTop) {
          await mainWindow.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await mainWindow.mouse.wheel(0, 60);
        }
        return onTop;
      }, { timeout: 15_000, intervals: [400] }).toBe(true);
    }
  }

  await laneCard.getByTestId(TEST_IDS.denyButton).click();
  await expect(laneCard).toHaveCount(0);
  await dock.getByTestId(TEST_IDS.denyButton).click();
  await expect(dock).toHaveCount(0);
});
