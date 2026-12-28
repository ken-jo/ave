import { test, expect } from './fixtures.js';
import { openInlineSettings } from './inline-settings.js';
import { normalizeCssColor } from '../../color-helpers.js';
import { relativeLuminance } from '../../contrast-helpers.js';
import { SCHEMES } from '../../../src/ui/renderer/theme/schemes/index.js';
import { DEFAULT_APPEARANCE } from '../../../src/shared/appearance-settings.js';

test('appearance mode and schemes update painted UI', async ({ app, mainWindow }) => {
  const page = await openInlineSettings(app, mainWindow, 'appearance');
  await page.getByTestId('appearance-mode-system').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('appearance-mode-dark')).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'dark');
  for (const mode of ['dark', 'light'] as const) {
    await page.getByTestId(`appearance-mode-${mode}`).click();
    await expect(page.locator('html')).toHaveAttribute('data-shell', mode);
    for (const scheme of SCHEMES.filter((candidate) => candidate.shell === mode)) {
      await page.locator(`[data-scheme-id="${scheme.id}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('data-scheme', scheme.id);
      // The scheme paints the opaque card surfaces. On macOS the window ground (body) is deliberately clear over the window
      // material (html[data-glass], e7fbaf70d); elsewhere the body itself is painted.
      const colors = await page.evaluate(() => {
        const glass = document.documentElement.hasAttribute('data-glass');
        const ground = glass ? document.querySelector('[data-testid="pane"]') : document.body;
        if (!ground) throw new Error('painted surface missing');
        const style = getComputedStyle(ground);
        return { glass, bodyBackground: getComputedStyle(document.body).backgroundColor, background: style.backgroundColor, foreground: style.color };
      });
      if (colors.glass) expect(colors.bodyBackground).toBe('rgba(0, 0, 0, 0)');
      expect(colors.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(colors.foreground).not.toBe(colors.background);
    }
  }
  await page.getByTestId('appearance-mode-system').click();
  await expect(page.locator('[data-scheme-id]')).toHaveCount(SCHEMES.length);
});

test('the dark glass wash follows the live tint and accessibility settings', async ({ app, mainWindow }) => {
  const page = await openInlineSettings(app, mainWindow, 'appearance');
  const html = page.locator('html');
  const root = page.locator('#root');
  const slider = page.locator('#appearance-glass-tint-input');
  const readPaint = () => root.evaluate((element) => getComputedStyle(element).backgroundColor).then(normalizeCssColor);
  const clear = [0, 0, 0, 0];
  const media = await page.context().newCDPSession(page);
  const setMedia = (forcedColors: 'none' | 'active', transparency: 'no-preference' | 'reduce') =>
    media.send('Emulation.setEmulatedMedia', { features: [
      { name: 'forced-colors', value: forcedColors },
      { name: 'prefers-reduced-transparency', value: transparency },
    ] });

  await expect(html).toHaveAttribute('data-platform', process.platform);
  // Exercise the Windows renderer branch on every background test host.
  await html.evaluate((element) => {
    element.setAttribute('data-platform', 'win32');
    element.setAttribute('data-glass', '');
    element.setAttribute('data-glass-capable', '');
  });
  await setMedia('none', 'no-preference');
  await page.evaluate(() => window.aveApi.updateSettings({ appearance: { mode: 'dark', glassTint: 40 } }));
  await expect(slider).toHaveValue('40');
  await expect.poll(readPaint).toEqual([0, 0, 0, 0.4]);

  await slider.focus();
  await page.keyboard.down('ArrowRight');
  await expect.poll(readPaint).toEqual([0, 0, 0, 0.41]);
  expect(await page.evaluate(async () => (await window.aveApi.getSettings()).appearance.glassTint)).toBe(40);
  await page.keyboard.up('ArrowRight');
  await slider.press('Home');
  await expect.poll(readPaint).toEqual(clear);
  await expect.poll(() => page.evaluate(async () => (await window.aveApi.getSettings()).appearance.glassTint)).toBe(0);
  await page.evaluate(() => window.aveApi.updateSettings({ appearance: { glassTint: 40 } }));
  await expect.poll(readPaint).toEqual([0, 0, 0, 0.4]);

  await page.getByTestId('appearance-mode-light').click();
  await expect.poll(readPaint).toEqual(clear);
  await page.getByTestId('appearance-mode-dark').click();
  await expect.poll(readPaint).toEqual([0, 0, 0, 0.4]);

  await setMedia('none', 'reduce');
  await expect(slider).toBeDisabled();
  await expect.poll(readPaint).toEqual(clear);
  const bodyPaint = await page.locator('body').evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(normalizeCssColor(bodyPaint)[3]).toBe(1);
  await setMedia('active', 'no-preference');
  await expect.poll(readPaint).toEqual(clear);
  await setMedia('none', 'no-preference');
  await expect.poll(readPaint).toEqual([0, 0, 0, 0.4]);

  await html.evaluate((element) => element.setAttribute('data-platform', 'darwin'));
  await expect.poll(readPaint).toEqual(clear);
  await html.evaluate((element) => {
    element.setAttribute('data-platform', 'win32');
    element.removeAttribute('data-glass');
  });
  await expect.poll(readPaint).toEqual(clear);
  await html.evaluate((element) => element.setAttribute('data-glass', ''));
  await expect.poll(readPaint).toEqual([0, 0, 0, 0.4]);
  await root.evaluate((element) => element.setAttribute('data-ave-native-branch', ''));
  await expect.poll(readPaint).toEqual(clear);
});

test('terminal command input starts queued, saves immediate delivery and resets to queue', async ({ app, mainWindow, t }) => {
  const page = await openInlineSettings(app, mainWindow, 'appearance');
  const section = page.locator('[data-settings-section="appearance-terminal"]');
  const queued = section.getByRole('radio', { name: t('appearanceTab.terminalCommandQueue'), exact: true });
  await expect(queued).toBeChecked();
  await section.getByRole('radio', { name: t('appearanceTab.terminalCommandImmediate'), exact: true }).click();
  const saved = () => page.evaluate(async () => (await window.aveApi.getSettings()).appearance.terminal.commandInput);
  await expect.poll(saved).toBe('immediate');
  await page.getByRole('button', { name: t('settingsEditor.modifiedOnly'), exact: true }).click();
  const row = page.locator('[data-settings-actions="appearance-terminal"] [data-setting-id="appearance.terminal.commandInput"]');
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: t('settingsEditor.resetLabel', { label: t('appearanceTab.terminalCommandInput') }), exact: true }).click();
  await expect.poll(saved).toBe('queue');
  await expect(row).toHaveCount(0);
});

test('terminal font preview changes immediately and settings search jumps to its section', async ({ app, mainWindow, t }) => {
  const page = await openInlineSettings(app, mainWindow, 'appearance');
  const section = page.locator('[data-settings-section="appearance-terminal"]');
  const size = section.getByRole('group', { name: t('appearanceTab.terminalSize'), exact: true });
  const increase = size.getByRole('button', { name: `${t('appearanceTab.terminalSize')} +`, exact: true });
  for (let value = DEFAULT_APPEARANCE.terminalFont.size + 1; value <= 18; value++) {
    await increase.click();
    await expect(page.getByTestId('terminal-font-preview')).toHaveCSS('font-size', `${value}px`);
  }
  await expect(page.getByTestId('terminal-font-preview')).toHaveCSS('font-size', '18px');
  await expect.poll(() => page.evaluate(async () => (await window.aveApi.getSettings()).appearance.terminalFont.size)).toBe(18);
  // Filtering mounts every tab, and other tabs carry search fields of their own.
  const search = page.getByRole('searchbox', { name: t('settingsContent.search'), exact: true });
  await search.fill(t('appearanceTab.terminalTitle'));
  // Search filters the sections in place and counts the ones it keeps; Enter moves into the first of them.
  await expect(search.locator('..').getByRole('status')).toHaveText(t('settingsEditor.filteredCount', { count: 1 }));
  const shown = page.locator('[data-settings-section]:not([hidden])');
  await expect(shown).toHaveCount(1);
  await expect(shown).toHaveAttribute('data-settings-section', 'appearance-terminal');
  await search.press('Enter');
  await expect.poll(() => section.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(section).toBeInViewport();
});

test('all schemes keep status, line, selection and diff colors readable in the browser', async ({ mainWindow }) => {
  const surfaceNames = ['background', 'card', 'popover', 'muted', 'secondary', 'accent', 'message-user-bg', 'input-bar-bg', 'code-bg', 'surface-sunken', 'surface', 'surface-raised', 'surface-overlay'];
  const statusNames = ['destructive', 'warning', 'success', 'info', 'emphasis'];
  for (const scheme of SCHEMES) {
    await mainWindow.evaluate(async ({ id, shell }) => {
      await window.aveApi.updateSettings({ appearance: { mode: shell, [shell === 'dark' ? 'darkScheme' : 'lightScheme']: id } });
    }, scheme);
    await expect(mainWindow.locator('html')).toHaveAttribute('data-scheme', scheme.id);
    const colors = await mainWindow.evaluate((names) => {
      const probe = document.createElement('span');
      document.body.append(probe);
      try {
        return Object.fromEntries(names.map((name) => {
          probe.style.color = `hsl(var(--${name}))`;
          const channels = getComputedStyle(probe).color.match(/[\d.]+/g)?.slice(0, 3).map((value) => Number(value) / 255);
          if (!channels || channels.length !== 3) throw new Error(`Unresolved color: ${name}`);
          return [name, channels];
        }));
      } finally { probe.remove(); }
    }, [...surfaceNames, ...statusNames, 'ui-line', 'foreground', 'selection-bg', 'selection-fg']);
    const selectionAlpha = await mainWindow.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--selection-wash-alpha')));
    expect(selectionAlpha, `${scheme.id}: selection alpha`).toBeGreaterThan(0);
    const ratio = (a: number[], b: number[]) => {
      const x = relativeLuminance(a as [number, number, number]);
      const y = relativeLuminance(b as [number, number, number]);
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    const washed = (top: string, under: string, alpha: number) => colors[top]!.map((channel, index) => channel * alpha + colors[under]![index]! * (1 - alpha));
    for (const surface of surfaceNames) {
      for (const status of statusNames) expect(ratio(colors[status]!, colors[surface]!), `${scheme.id}: ${status}/${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(colors['ui-line']!, colors[surface]!), `${scheme.id}: line/${surface}`).toBeGreaterThanOrEqual(3);
      expect(ratio(colors['selection-fg']!, washed('selection-bg', surface, selectionAlpha)), `${scheme.id}: selection/${surface}`).toBeGreaterThanOrEqual(4.5);
      for (const status of ['success', 'destructive']) {
        expect(ratio(colors.foreground!, washed(status, surface, 0.15)), `${scheme.id}: diff ${status}/${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});
