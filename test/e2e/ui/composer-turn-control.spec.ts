// Computed-style failures need real CSS; renderer markup assertions alone cannot prove legibility or alignment.
import { test, expect } from './fixtures.js';
import { TEST_IDS, testIdSelector } from "../../../src/shared/test-ids.js";
import { launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";

// Scope locators to the main dock; side chat renders the same controls and test ids.
const MAIN = '[data-composer-surface="main"] ';

function parseRgb(value: string): [number, number, number] {
  const nums = value.match(/[\d.]+/g);
  if (!nums || nums.length < 3) throw new Error(`unparseable colour: ${value}`);
  return [Number(nums[0]), Number(nums[1]), Number(nums[2])];
}

// Measure contrast against the actual backdrop; different color values alone do not prove legibility.
function contrastRatio(a: string, b: string): number {
  const luminance = (colour: string) => {
    const channel = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const [r, g, bl] = parseRgb(colour);
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(bl);
  };
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('idle composer: the turn control is a quiet, icon-only send button', async ({ mainWindow }) => {
  const send = mainWindow.locator(MAIN + '[data-testid="composer-send-button"]');
  await expect(send).toBeVisible();
  await expect(mainWindow.locator(MAIN + '[data-testid="composer-cancel-button"]')).toHaveCount(0);

  const idle = await send.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      background: cs.backgroundColor,
      borderWidth: cs.borderTopWidth,
      depth: el.getAttribute('data-depth'),
      shadow: cs.boxShadow,
      label: (el.textContent ?? '').trim(),
      keycaps: el.querySelectorAll('kbd').length,
      glyphs: el.querySelectorAll('svg').length,
      ariaLabel: el.getAttribute('aria-label'),
    };
  });

  expect(idle.label).toBe('');
  expect(idle.keycaps).toBe(0);
  expect(idle.glyphs).toBe(1);
  expect(idle.ariaLabel).toBeTruthy();

  // Idle controls should remain quiet rather than painting a disabled solid disc: the raised plate of the other row
  // controls (docs/DESIGN.md, Depth), not the primary command.
  expect(idle.depth).toBe('raise');
  expect(idle.shadow).not.toBe('none');
});

test('typing turns the quiet control solid', async ({ mainWindow }) => {
  const send = mainWindow.locator(MAIN + '[data-testid="composer-send-button"]');
  // The send button is a press plate: its ground is the plate gradient (background-image), so the quiet-to-solid
  // change shows there, not in background-color.
  const ground = (el: Element) => `${getComputedStyle(el).backgroundColor} ${getComputedStyle(el).backgroundImage}`;
  const before = await send.evaluate(ground);

  const textarea = mainWindow.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
  await textarea.click();
  await textarea.fill('포털 세션 유지 시간 확인할 수 있나?');

  await expect.poll(() => send.evaluate(ground)).not.toBe(before);
  expect(await send.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
});

test('message queue panel shares the composer frame edges and paints visible actions', async ({ mainWindow }) => {
  await mainWindow.evaluate(() => {
    const store = (window as unknown as { __ave_message_queue_store__?: { add: (t: string) => void } })
      .__ave_message_queue_store__;
    store?.add('계속 확인해봐');
  });

  const panel = mainWindow.locator(MAIN + '[data-testid="message-queue-panel"]');
  await expect(panel).toBeVisible();
  const inject = mainWindow.locator(MAIN + '[data-testid="message-queue-row-send-now-button"]').first();
  await expect(inject).toBeVisible();

  const measured = await panel.evaluate((el) => {
    const panelBox = el.getBoundingClientRect();
    const frameBox = el.closest('[data-composer-surface="main"]')!
      .querySelector('[data-testid="composer-frame"]')!.getBoundingClientRect();
    const injectEl = el.querySelector('[data-testid="message-queue-row-send-now-button"]')!;
    // Translucent panel backgrounds require contrast against the nearest opaque ancestor.
    let opaque: HTMLElement | null = el as HTMLElement;
    let behindPanel = 'rgb(255, 255, 255)';
    while (opaque) {
      const bg = getComputedStyle(opaque).backgroundColor;
      const alpha = bg.match(/[\d.]+/g);
      const isOpaque = bg.startsWith('rgb(') || (alpha && alpha.length === 4 && Number(alpha[3]) === 1);
      if (isOpaque) { behindPanel = bg; break; }
      opaque = opaque.parentElement;
    }
    return {
      left: Math.round(panelBox.left),
      right: Math.round(panelBox.right),
      frameLeft: Math.round(frameBox.left),
      frameRight: Math.round(frameBox.right),
      frameWidth: frameBox.width,
      injectWidth: Math.round(injectEl.getBoundingClientRect().width),
      injectColor: getComputedStyle(injectEl).color,
      behindPanel,
    };
  });

  expect(measured.frameWidth).toBeGreaterThan(0);
  expect(measured.left).toBe(measured.frameLeft);
  expect(measured.right).toBe(measured.frameRight);

  // Measure visible width and contrast against the actual action backdrop.
  expect(measured.injectWidth).toBeGreaterThan(0);
  expect(contrastRatio(measured.injectColor, measured.behindPanel)).toBeGreaterThanOrEqual(4.5);
});

test('edit bubble is a single frame with a readable save button', async () => {
  // This layout check starts with stored history; creating its row must not require a configured model.
  const ctx = await launchSeededElectron({ historyRows: [
    { index: 0, role: "user", content: "포털 세션 유지 시간 확인할 수 있나?", createdAt: Date.now() - 1000 },
  ] });
  const mainWindow = ctx.page;
  try {
    const actions = mainWindow.locator('[data-testid="user-message-actions"]').first();
    await expect(actions).toBeAttached({ timeout: 15_000 });
    await actions.locator('button').first().click({ force: true });

    const bubble = mainWindow.locator('[data-testid="user-message-editor"]');
    await expect(bubble).toBeVisible({ timeout: 10_000 });

    const measured = await bubble.evaluate((el) => {
      const inner = el.querySelector('textarea')!;
      const save = el.querySelector('[data-testid="user-message-editor-save"]')!;
      const saveCs = getComputedStyle(save);
      return {
        bubbleBorderWidth: getComputedStyle(el).borderTopWidth,
        bubbleShadow: getComputedStyle(el).boxShadow,
        innerBorderWidth: getComputedStyle(inner).borderTopWidth,
        saveLabel: (save.textContent ?? '').trim(),
        saveColor: saveCs.color,
        // The command button paints its ground as a plate gradient; its bottom stop is the fill under the label.
        saveBackground: saveCs.getPropertyValue('--plate-bottom').trim() || saveCs.backgroundColor,
      };
    });

    // One frame: the bubble is a shadow-only plate (no drawn border), and the field inside draws none either.
    expect(measured.bubbleBorderWidth).toBe('0px');
    expect(measured.bubbleShadow).not.toBe('none');
    expect(measured.innerBorderWidth).toBe('0px');

    // Caption typography must not cause class merging to drop the button foreground color.
    expect(measured.saveLabel.length).toBeGreaterThan(0);
    expect(contrastRatio(measured.saveColor, measured.saveBackground)).toBeGreaterThanOrEqual(4.5);
  } finally {
    await teardownSeededElectron(ctx);
  }
});
