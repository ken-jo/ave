import { test, expect, type Page } from '@playwright/test';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHANNELS } from '../../../src/contract/app-contract.js';
import { contrastRatio } from '../../../src/ui/renderer/theme/resolve-theme.js';
import { sendRendererEvent } from './renderer-events.js';
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from './seeded-electron.js';

// Four shell defects the owner reported on the H shell, measured in the running app: the rail's side padding, opaque fills
// on rail buttons at rest, the sidebar's recent section, and the bell's count badge cut off at the window's top edge.

const ACTIVE = 'e2000000-bb11-4cc2-8dd3-eeeeeeeeeeee';
const recentId = (n: number) => `e3000000-0000-4000-8000-00000000000${n}`;
// The rail's buttons, and the card header whose house sits on the same card.
const REST_BUTTONS = ['sidebar-project-button', 'sidebar-new-chat', 'sidebar-web', 'sidebar-terminal', 'sidebar-folder', 'sidebar-search', 'sidebar-project-header'];
const CONFIGS = [
  { mode: 'light', scheme: 'github-light', glass: true },
  { mode: 'light', scheme: 'github-light', glass: false },
  { mode: 'dark', scheme: 'github-dark', glass: true },
  { mode: 'dark', scheme: 'github-dark', glass: false },
] as const;

async function applyConfig(page: Page, config: (typeof CONFIGS)[number]) {
  await page.evaluate(async ({ mode, scheme, glass }) => {
    const root = document.documentElement as HTMLElement & { __aveGlass?: string | null };
    if (root.__aveGlass === undefined) root.__aveGlass = root.getAttribute('data-glass');
    if (glass && root.__aveGlass !== null) root.setAttribute('data-glass', root.__aveGlass);
    if (!glass) root.removeAttribute('data-glass');
    await window.aveApi.updateSettings({ appearance: { mode, [mode === 'dark' ? 'darkScheme' : 'lightScheme']: scheme } });
  }, config);
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-scheme'))).toBe(config.scheme);
}

/** A theme token as an opaque rgb() string. */
async function token(page: Page, name: string): Promise<string> {
  return page.evaluate((variable) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = `hsl(var(${variable}))`;
    document.body.appendChild(probe);
    try { return getComputedStyle(probe).backgroundColor; } finally { probe.remove(); }
  }, name);
}

/** The rows of the recent section, top to bottom, up to its more row. */
async function recentRows(page: Page): Promise<string[]> {
  return page.getByTestId('sidebar-tree-header-recent').evaluate((header) => {
    const rows: string[] = [];
    for (let next = header.nextElementSibling; next; next = next.nextElementSibling) {
      const key = next.getAttribute('data-tree-key');
      if (next.getAttribute('role') !== 'treeitem' || !key || key.startsWith('more:')) break;
      rows.push(key);
    }
    return rows;
  });
}

const hex = (rgb: string) => `#${(rgb.match(/[\d.]+/g) ?? []).slice(0, 3).map((channel) => Number(channel).toString(16).padStart(2, '0')).join('')}`;

test('rail, recent section and bell badge hold in github light and dark, glass on and off', async () => {
  const context = await launchSeededElectron({
    seedApiKey: false,
    historyRows: [{ role: 'user', content: 'Pinned conversation' }],
    sessionTitle: 'Pinned conversation',
    prepareHome: (aveHome) => {
      const now = Date.now();
      for (let n = 1; n <= 7; n++) {
        const id = recentId(n);
        const at = new Date(now - n * 3_600_000);
        writeFileSync(join(aveHome, 'sessions', `${id}.jsonl`), `${JSON.stringify({ role: 'user', content: `Recent chat ${n}` })}\n`);
        writeFileSync(join(aveHome, 'sessions', `${id}.meta.json`), JSON.stringify({ title: `Recent chat ${n}` }));
        for (const file of [`${id}.jsonl`, `${id}.meta.json`]) utimesSync(join(aveHome, 'sessions', file), at, at);
      }
    },
    settings: { ...buildLlmSettings(undefined, ''), system: { sidebarState: 'expanded' } },
  });
  try {
    const { page, app } = context;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await setWindowSize(app, 1243, 768);
    const glassAvailable = await page.evaluate(() => document.documentElement.hasAttribute('data-glass'));
    if (process.platform === 'darwin') expect(glassAvailable, 'Native material must be on for the glass half').toBe(true);

    // Pin the active conversation, so the pinned section stands above the recent one.
    await page.getByTestId(`sidebar-row-session-${ACTIVE}`).hover();
    await page.getByTestId(`sidebar-session-pin-${ACTIVE}`).click({ force: true });
    await expect(page.getByTestId('sidebar-tree-header-pinned')).toBeVisible();

    // ── Item 1: the rail keeps its controls but loses most of its side padding.
    const rail = page.getByTestId('sidebar-rail');
    const padding = await rail.evaluate((element) => {
      const card = element.getBoundingClientRect();
      const launcher = element.querySelector('[data-testid="sidebar-new-chat"]');
      if (!launcher) throw new Error('The rail has no new-chat launcher');
      const button = launcher.getBoundingClientRect();
      return { card: card.width, left: button.left - card.left, right: card.right - button.right };
    });
    // The card is 46px (px, like every shell geometry token); the control is 2.25rem, so its side padding follows the type scale.
    expect.soft(padding.card, 'rail card width').toBe(46);
    expect.soft(Math.abs(padding.left - padding.right)).toBeLessThan(1);
    // At the largest text scale the control grows to 40.5px and still leaves room for its 2px focus ring inside the card.
    await page.evaluate(() => window.aveApi.updateSettings({ appearance: { font: { sizeScale: 1.125 } } }));
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ave-font-size-scale').trim())).toBe('1.125');
    const large = await rail.evaluate((element) => {
      const card = element.getBoundingClientRect();
      return [...element.querySelectorAll('[data-testid="sidebar-project-button"], [data-testid="sidebar-new-chat"], [data-testid="sidebar-web"], [data-testid="sidebar-terminal"], [data-testid="sidebar-folder"], [data-testid="sidebar-search"]')]
        .map((button) => { const box = button.getBoundingClientRect(); return { id: button.getAttribute('data-testid'), width: box.width, left: box.left - card.left, right: card.right - box.right, card: card.width }; });
    });
    expect.soft(large.length).toBe(6);
    for (const control of large) {
      expect.soft(control.card, 'rail card width at 1.125').toBe(46);
      expect.soft(Math.min(control.left, control.right), `${control.id}: ring room at 1.125`).toBeGreaterThanOrEqual(2);
      expect.soft(control.width, `${control.id}: width at 1.125`).toBeCloseTo(40.5, 1);
    }
    await page.evaluate(() => window.aveApi.updateSettings({ appearance: { font: { sizeScale: 0.875 } } }));
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ave-font-size-scale').trim())).toBe('0.875');

    // ── Item 3 runs once: it depends on the list, not on the scheme.
    await page.getByTestId('sidebar-project-home').click();
    const recent = page.getByTestId('sidebar-tree-header-recent');
    await expect.soft(recent).toHaveText(/^(Recent|최근 항목)$/);
    await expect.soft(page.locator('[data-testid^="sidebar-tree-header-"]')).toHaveCount(2);
    const section = (await recent.count()) === 0 ? { rows: [], more: null } : await recent.evaluate((header) => {
      const rows: string[] = [];
      let more: string | null = null;
      for (let next = header.nextElementSibling; next; next = next.nextElementSibling) {
        const key = next.getAttribute('data-tree-key');
        if (next.getAttribute('role') !== 'treeitem' || !key) break;
        if (key.startsWith('more:')) { more = next.getAttribute('data-testid'); break; }
        rows.push(key);
      }
      return { rows, more };
    });
    expect.soft(section.rows).toEqual([1, 2, 3, 4, 5].map((n) => `session:${recentId(n)}`));
    expect.soft(section.more).toBe('sidebar-tree-more-project');
    // Seven recent conversations, five shown: the more row counts the other two.
    await expect.soft(page.getByTestId('sidebar-tree-more-project')).toHaveText(/^(Show 2 earlier items|이전 항목 2개 더 보기)$/);
    await expect(page.getByTestId(`sidebar-row-session-${ACTIVE}`)).toBeVisible();

    // A conversation past the first five stays in the list while it is selected, without opening the rest.
    await page.getByTestId('sidebar-tree-more-project').click();
    await page.getByTestId(`sidebar-session-${recentId(7)}`).click();
    await expect(page.getByTestId(`sidebar-row-session-${recentId(7)}`)).toHaveAttribute('aria-selected', 'true');
    // A fresh list after a reload starts at five again, and keeps the selected seventh. The probe times when the first rows
    // and the seventh appear, to measure how late the selection arrives after the first paint of the list.
    await page.addInitScript((key) => {
      const marks: Record<string, number> = {};
      (window as unknown as { __treeMarks: typeof marks }).__treeMarks = marks;
      new MutationObserver(() => {
        if (marks.first === undefined && document.querySelector('[data-tree-key^="session:"]')) marks.first = performance.now();
        if (marks.selected === undefined && document.querySelector(`[data-tree-key="${key}"]`)) marks.selected = performance.now();
      }).observe(document, { childList: true, subtree: true });
    }, `session:${recentId(7)}`);
    await page.reload();
    await expect(page.getByTestId('sidebar-tree-header-recent')).toBeVisible();
    await expect.poll(() => recentRows(page)).toEqual([1, 2, 3, 4, 5, 7].map((n) => `session:${recentId(n)}`));
    await expect.soft(page.getByTestId('sidebar-tree-more-project')).toHaveText(/^(Show 1 earlier items?|이전 항목 1개 더 보기)$/);
    await expect(page.getByTestId(`sidebar-row-session-${recentId(7)}`)).toHaveAttribute('aria-selected', 'true');
    const marks = await page.evaluate(() => (window as unknown as { __treeMarks: Record<string, number> }).__treeMarks);
    test.info().annotations.push({ type: 'restore-shift', description: `first rows ${marks.first?.toFixed(0)}ms, selected seventh ${marks.selected?.toFixed(0)}ms, late by ${((marks.selected ?? 0) - (marks.first ?? 0)).toFixed(0)}ms` });

    // ── Item 4: the unread mark on the notices button.
    await sendRendererEvent(app, page, CHANNELS.plugins.installResult, { slug: 'shell-polish-notice', success: true });
    await expect(page.getByTestId('notification-bell-unread')).toBeVisible();

    for (const config of CONFIGS) {
      if (config.glass && !glassAvailable) continue;
      await applyConfig(page, config);
      const label = `${config.scheme}/glass-${config.glass ? 'on' : 'off'}`;
      const card = await token(page, '--card');
      const surface = await token(page, '--surface');

      // Item 3: the headers are plain captions on the card, no band of their own.
      for (const header of ['pinned', 'recent']) {
        if ((await page.getByTestId(`sidebar-tree-header-${header}`).count()) === 0) continue;
        const fill = await page.getByTestId(`sidebar-tree-header-${header}`).evaluate((element) => [getComputedStyle(element).backgroundColor, getComputedStyle(element).position]);
        expect.soft(fill, `${label}: ${header} header`).toEqual(['rgba(0, 0, 0, 0)', 'static']);
      }

      // Item 2: at rest, nothing inside a rail button paints a fill: each shows the rail card itself.
      const painted = await page.evaluate((ids) => ids.flatMap((id) => {
        const button = document.querySelector(`[data-testid="${id}"]`);
        if (!button) return [`${id}: missing`];
        return [button, ...button.querySelectorAll('*')].flatMap((element) => {
          const style = getComputedStyle(element);
          const clear = style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none';
          return clear || element.getAttribute('data-testid')?.endsWith('-alert') ? [] : [`${id} ${element.tagName} ${style.backgroundColor} ${style.backgroundImage}`];
        });
      }), REST_BUTTONS);
      expect.soft(painted, `${label}: rail buttons at rest`).toEqual([]);

      // Item 2: the current view's plate is a step from the rail card, opaque or glass, and never pure white.
      await page.getByTestId('toolbar-work-board').click();
      const plate = rail.locator(':scope > [data-selection-plate]');
      await expect(plate).toHaveCSS('visibility', 'visible');
      const fills = await plate.evaluate((element) => {
        const style = getComputedStyle(element);
        const stops = style.backgroundImage === 'none' ? [] : style.backgroundImage.match(/rgba?\([^)]+\)/g) ?? [];
        return [style.backgroundColor, ...stops].filter((color) => color !== 'rgba(0, 0, 0, 0)');
      });
      expect(fills.length, `${label}: plate fill`).toBeGreaterThan(0);
      for (const fill of fills) {
        expect.soft(fill, `${label}: plate is not white`).not.toBe('rgb(255, 255, 255)');
        expect.soft(contrastRatio(hex(fill), hex(card)), `${label}: plate ${fill} on card ${card}`).toBeGreaterThanOrEqual(1.06);
        expect.soft(contrastRatio(hex(fill), hex(surface)), `${label}: plate ${fill} on surface ${surface}`).toBeGreaterThanOrEqual(1.06);
      }
      await page.getByTestId('sidebar-project-home').click();
      await expect(plate).toHaveCSS('visibility', 'hidden');

      // Item 4: the whole badge is on screen and nothing clips it; points inside it reach the button, not something above.
      const badge = await page.getByTestId('notification-bell-unread').evaluate((element) => {
        const box = element.getBoundingClientRect();
        const clippedBy = [];
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
          const outer = parent.getBoundingClientRect();
          if (box.top < outer.top || box.left < outer.left || box.bottom > outer.bottom || box.right > outer.right) clippedBy.push(parent.getAttribute('data-testid') ?? parent.className.slice(0, 60));
        }
        // The badge passes clicks to the button (pointer-events: none), which hit testing skips; take hits for this probe only, so
        // a point that lands on anything painted above the badge shows up as a miss.
        const cx = (box.left + box.right) / 2, cy = (box.top + box.bottom) / 2, r = box.height / 2 - 1.5;
        const before = element.style.pointerEvents;
        element.style.setProperty('pointer-events', 'auto', 'important');
        const hits = ([[cx, cy - r], [cx, cy + r], [cx - r, cy], [cx + r, cy]] as const).map(([x, y]) => {
          const hit = document.elementFromPoint(x, y);
          return Boolean(hit && (hit === element || element.contains(hit)));
        });
        element.style.pointerEvents = before;
        return { box: [box.top, box.left, box.bottom, box.right], width: innerWidth, height: innerHeight, clippedBy, hits };
      });
      expect.soft(badge.box[0], `${label}: badge top`).toBeGreaterThanOrEqual(0);
      expect.soft(badge.box[1]).toBeGreaterThanOrEqual(0);
      expect.soft(badge.box[3]).toBeLessThanOrEqual(badge.width);
      expect.soft(badge.box[2]).toBeLessThanOrEqual(badge.height);
      expect.soft(badge.clippedBy, `${label}: clipping ancestors`).toEqual([]);
      expect.soft(badge.hits, `${label}: badge edge hits`).toEqual([true, true, true, true]);
    }
  } finally {
    await teardownSeededElectron(context);
  }
});
