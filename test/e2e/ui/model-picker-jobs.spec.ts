import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Locator } from "@playwright/test";
import { llmModelListCacheKey } from "../../../src/shared/llm-model-list.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { expect, test } from "./fixtures.js";
import { makeTestT } from "./i18n.js";
import { openInlineSettings } from "./inline-settings.js";
import { setWindowSize } from "./seeded-electron.js";

/** Every settings row that chooses a model opens the composer's list, sorted by what the row's job needs. */

const FETCHED_AT = "2026-01-01T00:00:00.000Z";
const LONG = Array.from({ length: 60 }, (_, index) => ({ id: `vendor-${index % 6}/talker-${index}`, outputModalities: ["text"], contextLength: 128_000 }));
const CHAT_MODEL = "vendor-0/talker-0";
const ROUTER_ENTRIES = [
  ...LONG,
  { id: "vendor-1/llama-guard-4", outputModalities: ["text"] },
  { id: "vendor-2/vectors-large", outputModalities: ["embeddings"] },
  { id: "vendor-3/judge-8b", outputModalities: ["decisions"] },
];

test.use({
  seedApiKey: false,
  seedLlmProvider: "openrouter",
  seedLlmVendors: { openrouter: { model: CHAT_MODEL }, claude: { model: "claude-sonnet-5-5" }, openai: { model: "gpt-5.4" } },
  seedLlmModelListCache: {
    [llmModelListCacheKey("openrouter", "https://openrouter.ai/api/v1")]: {
      vendor: "openrouter", baseUrl: "https://openrouter.ai/api/v1", endpoint: "https://openrouter.ai/api/v1/models",
      models: ROUTER_ENTRIES.filter((entry) => entry.outputModalities[0] === "text").map((entry) => entry.id), modelEntries: ROUTER_ENTRIES, fetchedAt: FETCHED_AT,
    },
  },
});

let server: Server;
test.beforeAll(async () => {
  // A local model server: its chat list names ids only, its own list states what they are for.
  server = createServer((request, response) => {
    const body = request.url === "/v1/models" ? { data: ["llama3.3:latest", "nomic-embed-text:latest", "my-merge:latest"].map((id) => ({ id, owned_by: "library" })) }
      : request.url === "/api/tags" ? { models: [
        { name: "llama3.3:latest", capabilities: ["completion", "tools"] },
        { name: "nomic-embed-text:latest", capabilities: ["embedding"] },
        { name: "my-merge:latest" },
      ] }
      : request.url === "/embedders/v1/models" ? { data: [{ id: "only-vectors" }] }
      : request.url === "/embedders/api/v1/models" ? { models: [{ key: "only-vectors", type: "embedding" }] } : undefined;
    response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
test.afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

for (const { mode, language, width } of [
  { mode: "light", language: "ko", width: 1280 },
  { mode: "dark", language: "ko", width: 1280 },
  { mode: "dark", language: "en", width: 620 },
] as const) {
  test(`every model row opens the shared list for its job (${mode}, ${language}, ${width})`, async ({ app, mainWindow }, testInfo) => {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await mainWindow.evaluate(async ({ mode, language, baseUrl, embeddersUrl }) => {
      const api = (window as unknown as { aveApi: AveApi }).aveApi;
      const saved = await api.updateSettings({
        appearance: { mode, language },
        llm: {
          vendors: { ollama: { baseUrl, model: "llama3.3:latest" }, lmstudio: { baseUrl: embeddersUrl, model: "only-vectors" } },
          fallbackChain: [{ provider: "ollama", model: "llama3.3:latest" }],
        },
      } as never);
      if ("ok" in saved && saved.ok === false) throw new Error(saved.error);
      for (const provider of ["claude", "openai", "openrouter"]) await api.setApiKey(provider, "sk-e2e-not-a-real-key");
      for (const local of [{ vendor: "ollama", baseUrl }, { vendor: "lmstudio", baseUrl: embeddersUrl }] as const) {
        const listed = await api.listLlmModels(local);
        if (!listed.ok) throw new Error(listed.error);
      }
    }, { mode, language, baseUrl, embeddersUrl: baseUrl.replace("/v1", "/embedders/v1") });

    const page = await openInlineSettings(app, mainWindow, "llm");
    await setWindowSize(app, width, 860);
    const narrow = width < 700;
    const openTab = async (tab: "llm" | "agent-setup" | "permissions") => {
      const back = page.getByTestId("settings-mobile-back");
      if (narrow && await back.isVisible()) await back.click();
      await page.locator(`[role="tab"][id$="trigger-${tab}"]`).click();
      await expect(page.locator(`[data-settings-panel="${tab}"]`)).toBeVisible();
    };
    const popup = page.getByTestId("llm-tab:model-popup");
    const shot = async (name: string) => {
      await popup.evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished)).then(() => undefined));
      const box = await popup.boundingBox();
      if (!box) throw new Error("the popup has no box");
      const view = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      // Whole, inside the window, and above the settings page around it.
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(view.width + 1);
      expect(box.y + box.height).toBeLessThanOrEqual(view.height + 1);
      const footer = popup.getByTestId("model-picker-show-all");
      expect(await footer.evaluate((node) => { const r = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
      expect(await popup.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${mode}-${width}.png`) });
    };
    // Also the one still leaving: opened again before that, it keeps its state.
    const closed = () => expect(page.locator('[data-testid="llm-tab:model-popup"]')).toHaveCount(0);
    const open = async (field: Locator) => {
      await closed();
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeEnabled();
      await field.click();
      await expect(popup).toBeVisible();
    };
    const option = (id: string) => popup.getByRole("option").filter({ has: page.locator(`[data-model-id="${id}"]`) });
    const settings = () => page.evaluate(async () => await (window as unknown as { aveApi: AveApi }).aveApi.getSettings());

    await openTab("llm");
    await open(page.getByTestId("llm-model-select"));
    await expect(option(CHAT_MODEL)).toHaveAttribute("aria-selected", "true");
    await expect(option("vendor-2/vectors-large")).toHaveCount(0);
    await shot("chat-model");
    await page.keyboard.press("Escape");

    // Compaction, by pointer: a subscription cannot do it and says so; a local model can.
    await openTab("agent-setup");
    const compaction = page.getByTestId("compaction-model");
    await open(compaction);
    await popup.getByTestId("model-picker-tab:api:ollama").click();
    await expect(option("llama3.3:latest")).toBeVisible();
    await expect(option("nomic-embed-text:latest")).toHaveCount(0);
    await popup.getByTestId("model-picker-show-all").click();
    await expect(option("nomic-embed-text:latest")).toBeVisible();
    await shot("compaction-show-all");
    await option("llama3.3:latest").click();
    await expect(compaction).toContainText("llama3.3:latest");
    await expect.poll(async () => (await settings()).llm.compactionModelSelection?.model).toBe("llama3.3:latest");

    // Memory, by keyboard alone.
    const memory = page.getByTestId("memory-manager-model");
    await memory.focus();
    await page.keyboard.press("ArrowDown");
    await expect(popup.getByRole("searchbox")).toBeFocused();
    await page.keyboard.type("llama3.3");
    await page.keyboard.press("Enter");
    await expect(popup).toHaveCount(0);
    await expect(memory).toBeFocused();
    await expect.poll(async () => (await settings()).llm.memoryManagerModelSelection?.model).toBe("llama3.3:latest");

    await openTab("llm");
    await page.getByTestId("fallback-chain-toggle").click();
    const fallback = page.getByTestId("fallback-chain-model-0");
    await expect(fallback).toContainText("llama3.3:latest");
    // Nothing here can chat. By keyboard alone: show the rest and hide it again, then connect a provider, whose menu opens on this page and stays.
    await open(fallback);
    await popup.getByTestId("model-picker-tab:api:lmstudio").focus();
    await page.keyboard.press("Enter");
    await expect(popup.getByTestId("model-picker-nothing-fits")).toBeVisible();
    const tabTo = async (target: Locator) => {
      for (let step = 0; step < 12 && !await target.evaluate((node) => node === document.activeElement); step++) await page.keyboard.press("Tab");
      await expect(target).toBeFocused();
    };
    const showAll = popup.getByTestId("model-picker-show-all");
    await tabTo(showAll);
    await page.keyboard.press("Space");
    await expect(option("only-vectors")).toBeVisible();
    await page.keyboard.press("Space");
    await tabTo(popup.getByTestId("model-picker-connect-provider"));
    await page.keyboard.press("Enter");
    await closed();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect.poll(() => menu.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`connect-menu-${mode}-${width}.png`) });
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await open(fallback);
    await popup.getByRole("searchbox").fill("sonnet");
    await shot("fallback-search");
    await popup.getByRole("option").first().click();
    await expect(fallback).toContainText("sonnet");

    await openTab("permissions");
    const reviewer = page.getByTestId("permission-reviewer-model");
    await open(reviewer);
    await popup.getByTestId("model-picker-tab:api:openrouter").click();
    await shot("reviewer");
    await page.keyboard.press("Tab");
    await popup.getByTestId("model-picker-tab:api:ollama").click();
    await option("llama3.3:latest").focus();
    await page.keyboard.press("Enter");
    await expect(reviewer).toContainText("llama3.3:latest");
    await expect.poll(() => page.evaluate(async () => { const judge = await window.ave.permission.judgeGet(); return judge.ok && judge.settings.model?.model; })).toBe("llama3.3:latest");

    await openTab("agent-setup");
    const embedding = page.getByTestId("memory-embedding-model");
    await open(embedding);
    await popup.getByTestId("model-picker-tab:api:ollama").click();
    await expect(option("nomic-embed-text:latest")).toBeVisible();
    await expect(option("my-merge:latest")).toBeVisible();
    await expect(option("llama3.3:latest")).toHaveCount(0);
    await expect(option("nomic-embed-text:latest")).not.toHaveAttribute("aria-disabled", "true");
    await shot("embedding");
    await popup.getByTestId("model-picker-tab:api:claude").click();
    // Nothing answers for this provider here, and the list says that instead of "nothing fits".
    await expect(popup.getByTestId("model-picker-problem")).toHaveText(makeTestT(language)("llmTab.chatCatalogueFailed"));
    await shot("embedding-list-failed");
    await popup.getByTestId("model-picker-tab:api:openrouter").click();
    await expect(option("vendor-2/vectors-large")).toBeVisible();
    await popup.getByTestId("model-picker-show-all").click();
    await option("vendor-1/llama-guard-4").scrollIntoViewIfNeeded();
    // Stated as another kind: listed with the reason, and not to be picked.
    await expect(option("vendor-1/llama-guard-4")).toHaveAttribute("aria-disabled", "true");
    await shot("embedding-show-all");
    await option("vendor-2/vectors-large").click();
    await expect(embedding).toContainText("vendor-2/vectors-large");
    await closed();
    await page.screenshot({ path: testInfo.outputPath(`embedding-picked-${mode}-${width}.png`) });

    // The list failed here: the way to the provider leads to where one is connected.
    await open(embedding);
    await popup.getByTestId("model-picker-tab:api:claude").click();
    await popup.getByTestId("model-picker-connect").click();
    await expect(page.getByTestId("llm-tab:add-provider")).toBeVisible();
    await expect(page.locator('[data-settings-panel="llm"]')).toBeVisible();
  });
}
