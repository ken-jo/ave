// The action bar and the usage row below it must stay put across a reply from a loopback provider.
import { test, expect } from './fixtures.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { TEST_IDS, testIdSelector } from "../../../src/shared/test-ids.js";
import { buildLlmSettings } from './seeded-electron.js';

const MAIN = '[data-composer-surface="main"] ';
const CONTROLS = ['slash-picker-trigger', 'iab-attach-button', 'token-progress-ring', 'iab-sandbox-row', 'composer-send-button'];

type Box = { x: number; y: number; width: number; height: number; radius: string; border: string };

async function footer(page: Page): Promise<Record<string, Box>> {
  return page.evaluate(({ main, ids }) => {
    const box = (element: Element | null): Box => {
      if (!element) throw new Error("composer footer control not rendered");
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, radius: style.borderTopLeftRadius, border: style.borderTopWidth };
    };
    const out: Record<string, Box> = {
      frame: box(document.querySelector(`${main}[data-testid="composer-frame"]`)),
      bar: box(document.querySelector(`${main}[data-testid="input-action-bar"]`)),
    };
    for (const id of ids) out[id] = box(document.querySelector(`${main}[data-testid="${id}"]`));
    return out;
  }, { main: MAIN, ids: CONTROLS });
}

test('the composer footer is the same before the first send and after the reply, with one size of leading control', async ({ mainWindow }) => {
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "footer-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    for await (const _chunk of request) { /* drain */ }
    const chunk = (delta: Record<string, string>, finishReason: string | null) => `data: ${JSON.stringify({
      id: "footer", object: "chat.completion.chunk", created: 0, model: "footer-model",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.write(chunk({ content: "Done." }, null));
    response.write(chunk({}, "stop"));
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const settings = buildLlmSettings("openai-compatible", "footer-model");
    const llm = settings.llm as { vendors: Record<string, { baseUrl?: string }> };
    llm.vendors["openai-compatible"].baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await mainWindow.evaluate(async (llm) => {
      await (window as unknown as { aveApi: { updateSettings: (settings: unknown) => Promise<unknown> } }).aveApi.updateSettings({ llm });
    }, llm);
    await expect(mainWindow.locator(`${MAIN}[data-testid="iab-status-model"]`)).toContainText("footer-model");
    await expect(mainWindow.locator(`${MAIN}[data-testid="token-progress-ring"]`)).toBeVisible();

    const before = await footer(mainWindow);
    await expect(mainWindow.getByTestId('composer-shortcuts-button')).toHaveCount(0);
    await expect(mainWindow.getByTestId('iab-add-button')).toHaveCount(0);
    const leading = [before['slash-picker-trigger'], before['iab-attach-button']];
    for (const control of leading) {
      expect({ width: control.width, height: control.height, y: control.y, radius: control.radius })
        .toEqual({ width: leading[0].width, height: leading[0].height, y: leading[0].y, radius: leading[0].radius });
    }
    expect(before['composer-send-button'].height).toBe(leading[0].height);
    expect(leading[1].x).toBeGreaterThan(leading[0].x + leading[0].width);
    const ring = before['token-progress-ring'];
    const bottom = before['iab-sandbox-row'];
    expect(bottom.y).toBeGreaterThanOrEqual(before.frame.y + before.frame.height - 0.5);
    expect(ring.y).toBeGreaterThanOrEqual(bottom.y);
    expect(ring.y + ring.height).toBeLessThanOrEqual(bottom.y + bottom.height + 0.5);
    expect(ring.x).toBeGreaterThanOrEqual(bottom.x);
    expect(ring.x + ring.width).toBeLessThanOrEqual(bottom.x + bottom.width + 0.5);

    const textarea = mainWindow.locator(`${MAIN}${testIdSelector(TEST_IDS.composerTextarea)}`);
    await textarea.fill("Footer geometry turn");
    await textarea.press("Enter");
    await expect(mainWindow.getByText("Done.").first()).toBeVisible();
    await expect(mainWindow.locator(`${MAIN}[data-testid="composer-cancel-button"]`)).toHaveCount(0);
    await expect(mainWindow.locator(`${MAIN}[data-testid="composer-send-button"]`)).toBeVisible();
    await textarea.evaluate((node) => (node as HTMLTextAreaElement).blur());

    const after = await footer(mainWindow);
    for (const key of Object.keys(before)) {
      const a = before[key];
      const c = after[key];
      expect({ key, radius: c.radius, border: c.border }).toEqual({ key, radius: a.radius, border: a.border });
      for (const side of ["x", "y", "width", "height"] as const) {
        expect(Math.abs(c[side] - a[side]), `${key}.${side} moved after the turn`).toBeLessThanOrEqual(0.5);
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
