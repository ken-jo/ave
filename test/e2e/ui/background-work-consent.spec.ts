import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { test, expect } from './fixtures.js';
import { admitFixturePlugins } from './admit-fixture-plugins.js';
import { closeInlineSettings, openInlineSettings } from './inline-settings.js';
import { liveByTestId } from './live-locator.js';
import { quitElectron, setWindowSize } from './seeded-electron.js';
import {
  createFixtureRepo,
  removeFixtureRepo,
  startGitHttpServer,
  type FixtureRepo,
  type GitHttpServer,
} from '../../../src/marketplace/__tests__/fixtures/git-http-server.js';
import { jsonText } from '../../../src/marketplace/__tests__/fixtures/package-files.js';
import { agentPluginsDocument } from '../../../src/plugins/__tests__/test-helpers.js';
import { HOST_PROTOCOL_VERSION } from '../../../src/plugins/isolation/host-api-wire.js';
import type { GitMarketplaceResult, InstallPlanView, SourcePreviewResultView, SourceView } from '../../../src/shared/git-marketplace.js';
import type { AveApi } from '../../../src/ui/renderer/types.js';

// Pressing Install on the page that lists what an extension does by itself allows that work; an install nobody pressed
// allows nothing and says so in the inbox and the extension's settings. No dialog asks in either case.

const SOURCE_ID = 'harbor-tools';
const MIN_APP_VERSION = '0.12.0';
/** Each extension raises its one declared alert on its own timer, outside any tool call, until the app accepts it. */
const PRESSED = { name: 'harbor-digest', title: 'Harbor Digest', subject: 'Morning harbor digest' };
const UNPRESSED = { name: 'harbor-tide', title: 'Harbor Tide', subject: 'Evening tide digest' };

function packageFiles({ name, title, subject }: typeof PRESSED) {
  const file = (path: string, content: string) => ({ path: `plugins/${name}/${path}`, mode: '100644', content });
  const authority = {
    capabilities: ['background:call-llm'],
    networkAccess: { allowedDomains: ['api.example.com', 'files.example.com'], reasoning: 'Reads the harbor schedule and stores the digest.' },
    requires: { minAppVersion: MIN_APP_VERSION, hostProtocol: HOST_PROTOCOL_VERSION },
  };
  return [
    file('ave-package.json', jsonText({
      schemaVersion: 2, kind: 'plugin', name, version: '1.0.0', minAppVersion: MIN_APP_VERSION, hostProtocol: HOST_PROTOCOL_VERSION,
      payload: { authority, artifact: { tree: `plugins/${name}` } },
    })),
    file('plugin.json', jsonText(agentPluginsDocument({
      id: name, name: title, version: '1.0.0', description: 'Summarizes the harbor schedule every morning.', entry: 'dist/index.js', ...authority,
      tools: [{ name: `${name.replace('-', '_')}_ping`, description: 'Answer pong.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
      alerts: {
        reasoning: 'Tells you when the digest is ready.',
        kinds: [{
          id: 'digest', label: { en: 'Digest is ready', ko: '요약 준비 완료' }, description: { en: 'The digest of the day is ready.', ko: '오늘 요약이 준비되었습니다.' },
          defaultEnabled: true, visibility: 'user-visible', actionLabel: { en: 'Open', ko: '열기' },
          slots: { subject: { kind: 'text', maxLength: 80 } }, summary: { en: 'Ready: {subject}' }, prompt: { en: 'Open {subject}.' },
        }],
      },
    }))),
    file('dist/index.js', `export default function createPlugin({ hostApi }) {
  let timer;
  const raise = () => hostApi.raiseAlert({ kind: "digest", key: "today", slots: { subject: ${JSON.stringify(subject)} } })
    .then(() => clearInterval(timer), () => {});
  return {
    handlers: { ${name.replace('-', '_')}_ping: async () => "pong" },
    start() { timer = setInterval(raise, 1000); },
    stop() { clearInterval(timer); },
  };
}
`),
  ];
}

async function call<T>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  const result = await page.evaluate(
    ({ method, args }) => {
      const { gitMarketplace } = (window as unknown as { aveApi: { gitMarketplace: Record<string, ((...a: unknown[]) => Promise<unknown>) | undefined> } }).aveApi;
      return gitMarketplace[method]?.(...args);
    },
    { method, args },
  ) as GitMarketplaceResult<T>;
  if (!result.ok) throw new Error(`${method} failed: ${result.code}: ${result.message}`);
  return result.value;
}

const alertsFrom = async (page: Page, pluginId: string) =>
  (await page.evaluate(() => (window as unknown as { aveApi: AveApi }).aveApi.alerts?.listOpen()) ?? [])
    .filter(({ source }) => source.kind === 'alert' && source.pluginId === pluginId).map(({ summary }) => summary);

const allowed = async (page: Page, pluginId: string) => {
  const review = await page.evaluate((id) => (window as unknown as { aveApi: AveApi }).aveApi.getPluginBackgroundEffects(id), pluginId);
  return review.ok ? review.approved : review.error;
};

/** The settings pages open their own first-visit tour, which asks for nothing. */
const openDialogs = (page: Page) => page.locator('[role="dialog"]:not([data-testid="surface-guide"])').evaluateAll((dialogs) => dialogs.map((dialog) => `${dialog.getAttribute('data-testid')}: ${dialog.textContent}`));

/** The whole element is inside the window and nothing covers its middle. */
async function expectOnScreen(target: Locator) {
  await expect(target).toBeInViewport({ ratio: 1 });
  expect(await target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  })).toBe(true);
}

for (const [locale, width, height] of [['ko', 1280, 860], ['en', 620, 860]] as const) {
  test.describe(`install consent for background work, ${locale} at ${width}`, () => {
    test.use({ seedLocale: locale, seedViewFixturePlugin: false });
    test.setTimeout(240_000);
    let served: string;
    let server: GitHttpServer;
    let repo: FixtureRepo;

    test.beforeAll(async () => {
      served = mkdtempSync(join(tmpdir(), 'ave-e2e-background-work-'));
      server = await startGitHttpServer({ root: served });
      repo = createFixtureRepo(served, SOURCE_ID);
      repo.commit({ 'README.md': 'Extensions that work by themselves.\n' }, 'start');
      repo.commitEntries([
        {
          path: 'marketplace.json', mode: '100644',
          content: jsonText({
            schemaVersion: 2, name: SOURCE_ID, displayName: 'Harbor Tools',
            packages: [PRESSED, UNPRESSED].map(({ name }) => ({ kind: 'plugin', name, path: `plugins/${name}` })),
          }),
        },
        ...packageFiles(PRESSED), ...packageFiles(UNPRESSED),
      ], 'publish');
    });

    test.afterAll(async () => {
      await server?.close();
      if (repo) await removeFixtureRepo(repo);
      if (served) rmSync(served, { recursive: true, force: true });
    });

    test('Install allows the listed work, and an install nobody pressed waits for settings', async ({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome, t }) => {
      const { app, mainWindow }: { app: ElectronApplication; mainWindow: Page } =
        await admitFixturePlugins({ app: seededApp, mainWindow: seededWindow, aveHome, userDataDir, tempHome });
      try {
        const preview = await call<SourcePreviewResultView>(mainWindow, 'previewSource', { input: server.url(SOURCE_ID), auth: 'none' });
        if (preview.type !== 'marketplace') throw new Error(`expected a marketplace preview, got ${preview.type}`);
        await call<SourceView>(mainWindow, 'addSource', { previewId: preview.previewId, id: SOURCE_ID });

        // 1. The page lists the work above Install, and pressing Install allows it.
        const settings = await openInlineSettings(app, mainWindow, 'marketplace');
        await settings.getByTestId(`git-marketplace:card:${SOURCE_ID}:plugin:${PRESSED.name}`).getByTestId('git-marketplace:card:state').click();
        const sheet = liveByTestId(mainWindow, 'git-marketplace:sheet');
        await setWindowSize(app, width, height, mainWindow);
        await sheet.getByTestId('git-marketplace:plan').click();
        const section = sheet.getByTestId('git-marketplace:background-work');
        await expect(sheet.getByText(t('backgroundWork.title'), { exact: true })).toBeVisible({ timeout: 60_000 });
        await expect(section).toContainText('api.example.com');
        await expect(section).toContainText(t('backgroundWork.llm'));
        await expect(section).toContainText(locale === 'ko' ? '요약 준비 완료' : 'Digest is ready');
        const consent = sheet.getByTestId('git-marketplace:background-work:consent');
        await expect(consent).toHaveText(t('backgroundWork.installAllows'));
        await expectOnScreen(consent);
        await expectOnScreen(sheet.getByTestId('git-marketplace:confirm'));
        await mainWindow.screenshot({ path: test.info().outputPath(`install-${locale}-${width}.png`) });
        await sheet.getByTestId('git-marketplace:confirm').click();
        await expect(sheet.getByTestId('git-marketplace:done')).toBeVisible({ timeout: 60_000 });
        await expect.poll(() => alertsFrom(mainWindow, PRESSED.name), { timeout: 30_000 }).toEqual([expect.stringContaining(PRESSED.subject)]);
        expect(await allowed(mainWindow, PRESSED.name)).toBe(true);
        await sheet.getByTestId('git-marketplace:sheet:close').click();
        await expect.poll(() => openDialogs(mainWindow)).toEqual([]);

        // 2. The same package kind installed with no page shown, as the boot installs do.
        const plan = await call<InstallPlanView>(mainWindow, 'planInstall', { sourceId: SOURCE_ID, kind: 'plugin', name: UNPRESSED.name });
        await call(mainWindow, 'executeInstall', plan.planId);
        // The host drops notices under the test runtime, so unit tests hold the refusal notice; here its timer has fired and nothing shows.
        await mainWindow.waitForTimeout(3_000);
        expect(await allowed(mainWindow, UNPRESSED.name)).toBe(false);
        expect(await alertsFrom(mainWindow, UNPRESSED.name)).toEqual([]);
        await expect.poll(() => openDialogs(mainWindow)).toEqual([]);

        await closeInlineSettings(app, settings);
        await setWindowSize(app, width, height, mainWindow);
        await mainWindow.getByTestId('notification-bell').click();
        const entries = mainWindow.getByTestId('notification-history-row');
        await expect(mainWindow.locator(`[data-notice-id="background-work:${PRESSED.name}"]`)).toHaveCount(0);
        const entry = entries.and(mainWindow.locator(`[data-notice-id="background-work:${UNPRESSED.name}"]`));
        await expect(entry).toContainText(t('backgroundWork.noticePending', { name: UNPRESSED.title }));
        await mainWindow.screenshot({ path: test.info().outputPath(`inbox-${locale}-${width}.png`) });
        await entry.getByRole('button', { name: t('backgroundWork.openSettings') }).click();

        const state = liveByTestId(mainWindow, `plugin-config:background-work:${UNPRESSED.name}`);
        await expect(state).toContainText(t('backgroundWork.statePending'));
        const allow = state.getByRole('button', { name: t('backgroundWork.allow') });
        await allow.scrollIntoViewIfNeeded();
        await expectOnScreen(allow);
        await mainWindow.screenshot({ path: test.info().outputPath(`settings-${locale}-${width}.png`) });
        await allow.click();
        await expect(state).toContainText(t('backgroundWork.stateAllowed'));
        await expect.poll(() => alertsFrom(mainWindow, UNPRESSED.name), { timeout: 30_000 }).toEqual([expect.stringContaining(UNPRESSED.subject)]);
        await mainWindow.getByTestId('notification-bell').click();
        await expect(entry).toHaveCount(0);
      } finally {
        await quitElectron(app);
      }
    });
  });
}
