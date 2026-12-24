import { setWindowSize } from "./seeded-electron.js";
import { test, expect } from './fixtures.js';
import { closeInlineSettings, openInlineSettings } from './inline-settings.js';
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { CHANNELS } from "../../../src/contract/app-contract.js";
import { llmImageInputKey } from "../../../src/shared/llm-vendor-defaults.js";
import { llmModelListCacheKey } from "../../../src/shared/llm-model-list.js";

// Long model catalogs need bounded popup geometry rather than selected-row alignment.

const OWNERS = Array.from({ length: 8 }, (_, i) => `upstream-owner-${i}`);
const SUFFIXES = [
  'instruct-preview:free',
  'instruct-2025-01-20:free',
  'instruct-fp8-turbo-preview',
  'long-context-preview',
  'quantized-awq-preview',
];
const MODEL_IDS = Array.from(
  { length: 80 },
  (_, i) => `${OWNERS[i % OWNERS.length]}/model-family-${i}-${SUFFIXES[i % SUFFIXES.length]}`,
);

const ENDPOINT = 'https://models.e2e.invalid/v1';

// Main owns the model list cache, so the catalog is seeded as a saved settings file rather than written from the renderer.
test.use({
  seedLlmProvider: 'openai-compatible',
  seedLlmVendors: { 'openai-compatible': { model: MODEL_IDS[0], baseUrl: ENDPOINT } },
  seedLlmModelListCache: {
    [llmModelListCacheKey('openai-compatible', ENDPOINT)]: {
      vendor: 'openai-compatible',
      baseUrl: ENDPOINT,
      endpoint: `${ENDPOINT}/models`,
      models: MODEL_IDS,
      modelEntries: MODEL_IDS.map((id, index) => ({
        id,
        provider: 'some-upstream-provider-name',
        contextLength: 1_048_576,
        pricing: { prompt: '0.00000012', completion: '0.00000042' },
        inputModalities: ['text', 'image'],
        supportedParameters: index % 11 === 0 ? ['reasoning', 'tools'] : ['reasoning'],
        tags: index === 1 ? { free: true, router: true, local: true } : index % 5 === 0 ? { free: true } : {},
      })),
      fetchedAt: '2026-01-01T00:00:00.000Z',
    },
  },
});

// The popup floor must distinguish a squeezed list while fitting the supported cap.
const MIN_POPUP_HEIGHT = 320;

for (const mode of ['dark', 'light'] as const) {
  for (const { name: sizeName, width } of [
    { name: 'wide', width: 1200 },
    { name: 'narrow', width: 620 },
  ]) {
    const locale = mode === 'dark' ? 'en' : 'ko';
    test(`model dropdown fits its field or the window and uses the available height (${mode}, ${sizeName}, ${locale})`, async ({
      app,
      mainWindow,
    }, testInfo) => {
      await app.evaluate(({ ipcMain }, channels) => {
        ipcMain.removeHandler(channels.hasApiKey);
        ipcMain.handle(channels.hasApiKey, (_event, provider) => provider === 'openai-compatible');
        ipcMain.removeHandler(channels.listLlmModels);
        ipcMain.handle(channels.listLlmModels, () => ({
          ok: false, error: 'model-list-fetch-failed', message: 'No remote catalog in this fixture',
        }));
      }, { hasApiKey: CHANNELS.settings.hasApiKey, listLlmModels: CHANNELS.settings.listLlmModels });
      const saved = await mainWindow.evaluate(
        async ({ mode, language, model, endpoint, imageInput }) => {
          const api = (window as unknown as {
            aveApi: { updateSettings: (patch: unknown) => Promise<unknown> };
          }).aveApi;
          return api.updateSettings({
            appearance: { mode, language },
            llm: {
              vendors: { 'openai-compatible': { model, baseUrl: endpoint, catalogModel: 'openai/gpt-3.5-turbo', imageInput } },
            },
          });
        },
        { mode, language: locale, model: MODEL_IDS[0], endpoint: ENDPOINT,
          imageInput: Object.fromEntries(MODEL_IDS.map((model) => [llmImageInputKey(model), true])),
        },
      );
      // A refused patch applies nothing, so a rejection here must fail the test rather than leave the defaults in place.
      expect(saved).not.toMatchObject({ ok: false });

      const settingsPage = await openInlineSettings(app, mainWindow, 'llm');
      await setWindowSize(app, width, 860);
      const shell = settingsPage.locator('[data-settings-layout]');
      await expect
        .poll(async () => shell.getAttribute('data-settings-layout'), { timeout: 5_000 })
        .toBe(sizeName === 'wide' ? 'wide' : 'narrow');
      if (sizeName === 'narrow') {
        // Narrow settings require drilling into the category before its controls exist.
        await settingsPage.getByRole('tab', { name: /Model|모델/ }).first().click();
        await expect(settingsPage.getByTestId(TEST_IDS.settingsMobileBack)).toBeVisible();
      }

      const modelSelect = settingsPage.getByTestId(TEST_IDS.llmModelSelect);
      await expect(modelSelect).toBeVisible({ timeout: 10_000 });
      // Wait for catalog hydration before expecting seeded model rows.
      await expect(
        settingsPage.locator('[data-testid^="llm-tab:connection-subline:"]').first(),
      ).toBeVisible({ timeout: 10_000 });
      await modelSelect.click();

      const content = settingsPage.locator('[data-testid="llm-tab:model-popup"]');
      await expect(content).toBeVisible({ timeout: 10_000 });
      await expect(content.locator('[data-model-row]').first()).toBeVisible();
      // The popup enters scaled (the shared float animation); its geometry is its resting box only once that settles.
      await content.evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished))
        .then(() => undefined));

      const measure = () => {
        const node = document.querySelector('[data-testid="llm-tab:model-popup"]') as HTMLElement | null;
        const trigger = document.querySelector('#model-select') as HTMLElement | null;
        const rect = (el: HTMLElement | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, width: r.width, height: r.height };
        };
        const items = [...(node?.querySelectorAll('[data-model-row]') ?? [])].map((el) => {
          const item = el as HTMLElement;
          const r = item.getBoundingClientRect();
          const label = item.querySelector('[data-model-id] > span > .flex-auto') as HTMLElement | null;
          const labelRect = label?.getBoundingClientRect();
          const badge = item.querySelector('[data-testid^="llm-tab:model-no-tools:"]') as HTMLElement | null;
          return {
            model: item.querySelector('[data-model-id]')?.getAttribute('data-model-id'),
            text: (item.textContent ?? '').slice(0, 60),
            right: r.right,
            scrollWidth: item.scrollWidth,
            clientWidth: item.clientWidth,
            labelRight: labelRect?.right ?? 0,
            labelWidth: labelRect?.width ?? 0,
            labelEllipsized: label ? getComputedStyle(label).textOverflow === 'ellipsis' : false,
            badgeText: badge?.textContent,
            badgeName: badge?.getAttribute('aria-label'),
            badgeHelp: badge?.getAttribute('title'),
            badgeWidth: badge?.getBoundingClientRect().width ?? 0,
            visionBadge: item.querySelector('[data-testid^="llm-tab:model-vision:"]') !== null,
          };
        });
        return {
          innerWidth: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          content: rect(node),
          trigger: rect(trigger),
          itemCount: items.length,
          items,
        };
      };
      const cdp = await settingsPage.context().newCDPSession(settingsPage);
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression: `(${measure.toString()})()`, returnByValue: true,
      });
      await cdp.detach();
      expect(exceptionDetails).toBeUndefined();
      const metrics = result.value as ReturnType<typeof measure>;
      await testInfo.attach('picker-row-metrics', {
        body: JSON.stringify(metrics, null, 2), contentType: 'application/json',
      });
      await testInfo.attach('picker', {
        body: await content.screenshot(), contentType: 'image/png',
      });

      expect(metrics.content).not.toBeNull();
      expect(metrics.trigger).not.toBeNull();
      const popup = metrics.content!;
      const trigger = metrics.trigger!;
      expect(metrics.itemCount).toBe(MODEL_IDS.length);

      // Provider tabs and names side by side need more room than a narrow field has; then the popup is wider and moves into the window.
      expect(popup.width).toBeGreaterThanOrEqual(Math.max(trigger.width, 370) - 1);
      if (sizeName === 'wide') {
        expect(Math.abs(popup.left - trigger.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(popup.width - trigger.width)).toBeLessThanOrEqual(1);
      }

      expect(popup.right).toBeLessThanOrEqual(metrics.innerWidth - 7);
      expect(popup.left).toBeGreaterThanOrEqual(7);
      expect(metrics.docScrollWidth).toBeLessThanOrEqual(metrics.innerWidth + 1);

      expect(popup.height).toBeGreaterThanOrEqual(MIN_POPUP_HEIGHT);

      for (const item of metrics.items) {
        expect(item.right).toBeLessThanOrEqual(popup.right + 1);
        // Horizontal clipping leaves over-wide rows unreachable; measure them against the popup.
        expect(item.scrollWidth, item.model ?? '').toBeLessThanOrEqual(item.clientWidth);
        expect(item.labelEllipsized).toBe(false);
        expect(item.labelWidth).toBeGreaterThan(0);
        expect(item.labelRight).toBeLessThanOrEqual(item.right + 1);
        if (!MODEL_IDS.includes(item.model ?? '')) continue;
        // Explicit user no-tools declarations outrank positive endpoint reports.
        expect(item.badgeText).toBe(locale === 'ko' ? '도구 미지원' : 'No tools');
        const help = locale === 'ko' ? '이 모델에는 도구를 보내지 않습니다' : 'Tools are not sent to this model.';
        expect(item.badgeName).toBe(help);
        expect(item.badgeHelp).toBe(help);
        expect(item.badgeWidth).toBeGreaterThan(0);
        expect(item.visionBadge).toBe(true);
      }

      await settingsPage.keyboard.press('Escape');
      await expect(content).toHaveCount(0);
      if (sizeName === 'wide') await closeInlineSettings(app, settingsPage);
    });
  }
}
