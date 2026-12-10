import { test, expect, type CDPSession, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { TEST_IDS } from '../../../src/shared/test-ids.js';
import { openInlineSettings } from './inline-settings.js';
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from './seeded-electron.js';

// Owner, 2026-12-10: the rail and the sidebar card had an edge and the content panel had none (its edge was a light inner
// lip that vanished on a light ground). Every shell card draws one edge (`--shell-card-edge`, the plane's 1px ring), and
// the focused pane among several draws the same ring 2px, outside its box, so nothing moves when focus does.

const CONFIGS = [
  { mode: 'light', scheme: 'github-light', glass: false },
  { mode: 'light', scheme: 'github-light', glass: true },
  { mode: 'dark', scheme: 'github-dark', glass: false },
  { mode: 'dark', scheme: 'github-dark', glass: true },
] as const;
type Config = (typeof CONFIGS)[number];

async function applyConfig(page: Page, config: Config) {
  await page.evaluate(async ({ mode, scheme, glass }) => {
    const root = document.documentElement as HTMLElement & { __aveGlass?: string | null };
    if (root.__aveGlass === undefined) root.__aveGlass = root.getAttribute('data-glass');
    // Glass on means the window's own material when it has one, and the glass rules over the canvas otherwise.
    if (glass) root.setAttribute('data-glass', root.__aveGlass ?? '');
    else root.removeAttribute('data-glass');
    await window.aveApi.updateSettings({ appearance: { mode, [mode === 'dark' ? 'darkScheme' : 'lightScheme']: scheme } });
  }, config);
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-scheme'))).toBe(config.scheme);
}

async function setMedia(session: CDPSession, forcedColors: 'none' | 'active', transparency: 'no-preference' | 'reduce') {
  await session.send('Emulation.setEmulatedMedia', { features: [
    { name: 'forced-colors', value: forcedColors },
    { name: 'prefers-reduced-transparency', value: transparency },
  ] });
}

type CardEdge = {
  id: string;
  rect: { left: number; top: number; right: number; bottom: number };
  border: string;
  outline: { style: string; width: string; color: string; offset: string };
  /** Every drawn ring in the box shadow (a layer with no offset and no blur, a spread, and a visible colour). */
  rings: string[];
  boxShadow: string;
  focused: boolean;
};

async function measure(page: Page, name: string): Promise<{ cards: CardEdge[]; anchors: Record<string, number[]> }> {
  await expect.poll(() => page.evaluate(() => document.getAnimations().every(
    (animation) => animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity,
  ))).toBe(true);
  const result = await page.evaluate(() => {
    const visible = (element: Element) => element.getBoundingClientRect().width > 0;
    const cards: Array<[string, Element]> = [];
    for (const id of ['sidebar-rail', 'sidebar-card']) {
      const element = document.querySelector(`[data-testid="${id}"]`);
      if (element && visible(element)) cards.push([id, element]);
    }
    document.querySelectorAll('[data-testid="pane"]').forEach((pane, index) => {
      if (visible(pane)) cards.push([`pane-${index}`, pane]);
    });
    // A side panel floating over the conversation is a card of its own; docked, it is part of its pane.
    document.querySelectorAll('[data-panel-mode] > aside').forEach((panel, index) => {
      if (!visible(panel)) return;
      const mode = panel.parentElement?.getAttribute('data-panel-mode');
      cards.push([`side-panel-${mode}-${index}`, panel]);
    });
    const layers = (value: string) => {
      const out: string[] = [];
      let depth = 0;
      let current = '';
      for (const char of value) {
        if (char === '(') depth += 1;
        if (char === ')') depth -= 1;
        if (char === ',' && depth === 0) { out.push(current.trim()); current = ''; } else current += char;
      }
      out.push(current.trim());
      return out;
    };
    const rings = (value: string) => value === 'none' ? [] : layers(value).filter((layer) => {
      const colour = /^(?:rgba?|oklab|oklch|color|hsla?)\([^)]*\)/.exec(layer)?.[0] ?? '';
      const lengths = layer.slice(colour.length).trim().split(/\s+/);
      const transparent = /^rgba\(\d+, \d+, \d+, 0\)$/.test(colour);
      return !transparent && lengths[0] === '0px' && lengths[1] === '0px' && lengths[2] === '0px' && lengths[3] !== '0px';
    });
    const round = (value: number) => Math.round(value * 100) / 100;
    const measured = cards.map(([id, element]) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return {
        id,
        rect: { left: round(rect.left), top: round(rect.top), right: round(rect.right), bottom: round(rect.bottom) },
        border: `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderInlineStartWidth}`,
        outline: { style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor, offset: style.outlineOffset },
        rings: rings(style.boxShadow),
        boxShadow: style.boxShadow,
        focused: element.getAttribute('data-focused') === 'true',
      };
    });
    // Content that would jump if an edge took room: each card's box, its first header row, and the composer.
    const anchors: Record<string, number[]> = {};
    for (const [id, element] of cards) {
      const rect = element.getBoundingClientRect();
      anchors[id] = [rect.left, rect.top, rect.width, rect.height];
      const header = element.querySelector('[data-testid="pane-header"] > :first-child');
      if (header) {
        const box = header.getBoundingClientRect();
        anchors[`${id}-header`] = [box.left, box.top, box.width, box.height];
      }
      const composer = element.querySelector('textarea');
      if (composer) {
        const box = composer.getBoundingClientRect();
        anchors[`${id}-composer`] = [box.left, box.top, box.width, box.height];
      }
    }
    return { cards: measured, anchors };
  });
  const dir = process.env.AVE_SHELL_EDGE_CAPTURE_DIR ?? test.info().outputPath('captures');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(result, null, 2));
  await page.screenshot({ path: join(dir, `${name}.png`) });
  return result;
}

const ringColour = (ring: string) => /^.*\)/.exec(ring)?.[0] ?? '';
const ringWidth = (ring: string) => ring.trim().split(/\s+/).at(-1);

/** Every card draws exactly one ring, in one colour, 1px; the focused pane among several draws it 2px and firmer. */
function expectEdges(cards: CardEdge[], focusedPane: string | null) {
  const edged = cards.filter((card) => !card.id.startsWith('side-panel-docked'));
  expect(edged.length).toBeGreaterThan(1);
  const rest = ringColour(edged.find((card) => card.id !== focusedPane)?.rings[0] ?? '');
  for (const card of edged) {
    expect(card.border, `${card.id} draws no border`).toMatch(/^0px /);
    expect(card.rings, `${card.id} draws one edge`).toHaveLength(1);
    const colour = ringColour(card.rings[0] ?? '');
    if (card.id === focusedPane) expect(colour, `${card.id} focus edge is firmer`).not.toBe(rest);
    else expect(colour, `${card.id} edge colour`).toBe(rest);
    expect(ringWidth(card.rings[0] ?? ''), `${card.id} edge width`).toBe(card.id === focusedPane ? '2px' : '1px');
  }
  // A side panel docked in its pane is part of it: no card edge of its own, only the divider against the conversation.
  for (const card of cards.filter((card) => card.id.startsWith('side-panel-docked'))) {
    expect(card.rings, `${card.id} draws no card edge`).toEqual([]);
  }
}

/** Forced colours: no shadow survives, and each card draws the same widths as an outline outside its box. */
function expectForcedEdges(cards: CardEdge[], focusedPane: string | null) {
  const edged = cards.filter((card) => !card.id.startsWith('side-panel-docked'));
  const rest = edged.find((card) => card.id !== focusedPane);
  if (!rest) throw new Error('Expected an unfocused card');
  for (const card of edged) {
    expect(card.outline.style, `${card.id} forced edge`).toBe('solid');
    expect(card.outline.offset, `${card.id} forced edge sits outside`).toBe('0px');
    expect(card.outline.width, `${card.id} forced edge width`).toBe(card.id === focusedPane ? '2px' : '1px');
    if (card.id !== focusedPane) expect(card.outline.color).toBe(rest.outline.color);
  }
  if (focusedPane) expect(edged.find((card) => card.id === focusedPane)?.outline.color).not.toBe(rest.outline.color);
  for (const card of cards.filter((card) => card.id.startsWith('side-panel-docked'))) expect(card.outline.style).toBe('none');
}

/** Device pixels just outside a card's box, at the middle of each side: `distance` CSS px out. */
async function pixelsOutside(page: Page, rect: CardEdge['rect'], distance: number): Promise<number[][]> {
  const cssWidth = await page.evaluate(() => innerWidth);
  const { data, info } = await sharp(await page.screenshot()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const scale = info.width / cssWidth;
  const midX = (rect.left + rect.right) / 2;
  const midY = (rect.top + rect.bottom) / 2;
  // The pixel column or row that starts `distance` CSS px outside the edge, sampled at its centre.
  const points: Array<[number, number]> = [
    [rect.left - distance + 0.5, midY], [rect.right + distance - 0.5, midY],
    [midX, rect.top - distance + 0.5], [midX, rect.bottom + distance - 0.5],
  ];
  return points.map(([x, y]) => {
    const offset = (Math.floor(y * scale) * info.width + Math.floor(x * scale)) * info.channels;
    return [...data.subarray(offset, offset + info.channels)];
  });
}

const channelDelta = (a: number[], b: number[]) => Math.max(...a.slice(0, 3).map((value, index) => Math.abs(value - (b[index] ?? 0))));

/**
 * The thicker ring is painted, not clipped by the column the pane sits in: on every side, 1px and 2px outside the pane,
 * the pixel while the pane is focused differs from the one once focus has moved to the other pane. Returns the smallest
 * channel difference seen at each distance.
 */
async function expectFocusRingPainted(page: Page, pane: CardEdge, focus: () => Promise<void>, unfocus: () => Promise<void>, name: string) {
  await focus();
  const focused = [await pixelsOutside(page, pane.rect, 1), await pixelsOutside(page, pane.rect, 2)];
  await unfocus();
  const rest = [await pixelsOutside(page, pane.rect, 1), await pixelsOutside(page, pane.rect, 2)];
  await focus();
  const deltas = focused.map((sides, distance) => Math.min(...sides.map((pixel, side) => channelDelta(pixel, rest[distance]?.[side] ?? []))));
  const dir = process.env.AVE_SHELL_EDGE_CAPTURE_DIR ?? test.info().outputPath('captures');
  writeFileSync(join(dir, `${name}-focus-pixels.json`), JSON.stringify({ focused, rest, minDeltaAt1px2px: deltas }, null, 2));
  for (const [distance, delta] of deltas.entries()) expect(delta, `${name}: ${distance + 1}px outside, focus is visible`).toBeGreaterThanOrEqual(4);
  return deltas;
}

test('every shell card draws one edge and the focused pane among several draws it thicker, in place', async () => {
  test.setTimeout(300_000);
  const context = await launchSeededElectron({ historyRows: [], settings: { ...buildLlmSettings(), system: { sidebarState: 'expanded' } } });
  const { app, page } = context;
  const media = await page.context().newCDPSession(page);
  try {
    await setWindowSize(app, 1440, 900);
    await page.evaluate(() => document.fonts.ready);

    for (const config of CONFIGS) {
      const tag = `${config.mode}-${config.glass ? 'glass' : 'opaque'}`;
      await applyConfig(page, config);
      // One pane: a chat tab, the rail and the list card. Nothing to tell panes apart, so no card is emphasised.
      expectEdges((await measure(page, `chat-${tag}`)).cards, null);
    }

    await applyConfig(page, CONFIGS[0]);
    await openInlineSettings(app, page, 'appearance');
    await setWindowSize(app, 1440, 900);
    const settings = await measure(page, 'settings-light-opaque');
    expect(settings.cards.map((card) => card.id)).toContain('pane-0');
    expectEdges(settings.cards, null);
    await applyConfig(page, CONFIGS[2]);
    expectEdges((await measure(page, 'settings-dark-opaque')).cards, null);
    await applyConfig(page, CONFIGS[0]);

    // Two panes side by side.
    await page.getByTestId('pane-split').first().click();
    await page.getByTestId('pane-split-column').click();
    const panes = page.locator('[data-testid="pane"]:visible');
    await expect(panes).toHaveCount(2);
    await panes.nth(0).getByTestId('pane-header').click({ position: { x: 4, y: 4 } });
    await expect(panes.nth(0)).toHaveAttribute('data-focused', 'true');
    const first = await measure(page, 'split-focus-first-light');
    const firstFocused = first.cards.find((card) => card.focused);
    if (!firstFocused) throw new Error('Expected a focused pane');
    expect(first.cards.filter((card) => card.focused)).toHaveLength(1);
    expectEdges(first.cards, firstFocused.id);

    await panes.nth(1).getByTestId('pane-header').click({ position: { x: 4, y: 4 } });
    await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
    const second = await measure(page, 'split-focus-second-light');
    const secondFocused = second.cards.find((card) => card.focused)?.id ?? null;
    expect(secondFocused).not.toBeNull();
    expect(secondFocused).not.toBe(firstFocused.id);
    expectEdges(second.cards, secondFocused);
    // Focus moved and nothing else did: every card, header row and composer is where it was.
    expect(second.anchors).toEqual(first.anchors);

    const focusPane = (index: number) => async () => {
      await panes.nth(index).getByTestId('pane-header').click({ position: { x: 4, y: 4 } });
      await expect(panes.nth(index)).toHaveAttribute('data-focused', 'true');
      await measure(page, `split-focus-${index}-pixels`);
    };
    const secondCard = second.cards.find((card) => card.id === secondFocused);
    if (!secondCard) throw new Error('Expected the focused pane');
    await expectFocusRingPainted(page, secondCard, focusPane(1), focusPane(0), 'light');

    // Keyboard focus in the rail: the typing target stays the focused pane, so its emphasis stays and the rail draws the
    // default edge.
    await page.getByTestId('sidebar-rail').locator('button').first().focus();
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="sidebar-rail"]')))).toBe(true);
    const rail = await measure(page, 'split-focus-rail-light');
    expectEdges(rail.cards, secondFocused);
    expect(rail.anchors).toEqual(first.anchors);

    for (const config of CONFIGS.slice(1)) {
      await applyConfig(page, config);
      const tag = `${config.mode}-${config.glass ? 'glass' : 'opaque'}`;
      expectEdges((await measure(page, `split-${tag}`)).cards, secondFocused);
      if (config === CONFIGS[2]) await expectFocusRingPainted(page, secondCard, focusPane(1), focusPane(0), 'dark');
    }

    // Reduced transparency paints the glass opaque; the edges stay.
    await setMedia(media, 'none', 'reduce');
    expectEdges((await measure(page, 'split-dark-glass-reduced-transparency')).cards, secondFocused);
    await setMedia(media, 'none', 'no-preference');
    await applyConfig(page, CONFIGS[0]);

    // The side panel docked in the focused pane shares that pane's edge.
    await panes.nth(1).getByTestId(TEST_IDS.panePanelToggle).click();
    await expect(page.getByTestId(TEST_IDS.chatSidePanel).first()).toBeVisible();
    const docked = await measure(page, 'side-panel-docked-light');
    expect(docked.cards.some((card) => card.id.startsWith('side-panel-docked'))).toBe(true);
    expectEdges(docked.cards, secondFocused);
    await applyConfig(page, CONFIGS[2]);
    expectEdges((await measure(page, 'side-panel-docked-dark')).cards, secondFocused);

    // Forced colours drop every box shadow: the same widths come back as outlines in system colours.
    await setMedia(media, 'active', 'no-preference');
    expectForcedEdges((await measure(page, 'split-forced-colors')).cards, secondFocused);
    await setMedia(media, 'none', 'no-preference');
  } finally {
    await teardownSeededElectron(context, { terminate: true });
  }
});

test('a side panel floating over a narrow pane is a card with the same edge', async () => {
  const context = await launchSeededElectron({ historyRows: [], settings: { ...buildLlmSettings(), system: { sidebarState: 'rail' } } });
  const { app, page } = context;
  try {
    await setWindowSize(app, 560, 734);
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    await expect(page.locator('[data-panel-mode="overlay"] > aside')).toBeVisible();
    for (const config of [CONFIGS[0], CONFIGS[2]]) {
      await applyConfig(page, config);
      const { cards } = await measure(page, `side-panel-overlay-${config.mode}`);
      expect(cards.map((card) => card.id)).toContain('side-panel-overlay-0');
      expectEdges(cards, null);
    }
  } finally {
    await teardownSeededElectron(context, { terminate: true });
  }
});
