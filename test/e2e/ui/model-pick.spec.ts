// A model picked in the composer, in the real app: it stays in its conversation, moves with the project chosen for it, survives a restart
// and never reaches Settings, except for the first model of all. Loopback servers play two vendors; no real provider is asked.
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { ElectronApplication, Page, TestInfo } from "@playwright/test";
import { TEST_IDS, testIdSelector } from "../../../src/shared/test-ids.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { expect, test } from "./fixtures.js";
import { makeTestT } from "./i18n.js";
import { buildIsolatedElectronEnv, launchElectron, setWindowSize } from "./seeded-electron.js";

const MAIN = '[data-composer-surface="main"] ';
const DEFAULT = "house-model";
const PICKED = "light-model";

let server: Server;
let origin = "";
/** The model of every chat request, in order. */
const asked: string[] = [];

test.beforeAll(async () => {
  server = createServer(async (request, response) => {
    if (request.method === "GET") {
      const id = request.url?.startsWith("/light") ? PICKED : DEFAULT;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id }] }));
      return;
    }
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const { model, tools } = JSON.parse(text) as { model: string; tools?: unknown[] };
    if (tools?.length) asked.push(model);
    const chunk = (delta: object, finish: string | null) => ({ id: "c", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] });
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of [chunk({ role: "assistant", content: "Done." }, null), chunk({}, "stop")]) response.write(`data: ${JSON.stringify(part)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { server.closeAllConnections(); await new Promise((done) => server.close(done)); });
test.beforeEach(() => { asked.length = 0; });

async function connect(page: Page, mode: "light" | "dark", language: "ko" | "en", vendors: readonly ("openai-compatible" | "lmstudio")[]): Promise<void> {
  await page.evaluate(async ({ mode, language, origin, vendors }) => {
    const api = (window as unknown as { aveApi: AveApi }).aveApi;
    const baseUrls = { "openai-compatible": `${origin}/v1`, lmstudio: `${origin}/light/v1` };
    const saved = await api.updateSettings({
      appearance: { mode, language }, llm: { vendors: Object.fromEntries(vendors.map((vendor) => [vendor, { baseUrl: baseUrls[vendor] }])) },
    } as never);
    if ("ok" in saved && saved.ok === false) throw new Error(saved.error);
    if (vendors.includes("openai-compatible")) await api.setApiKey("openai-compatible", "sk-e2e-not-a-real-key");
    for (const vendor of vendors) {
      const listed = await api.listLlmModels({ vendor, baseUrl: baseUrls[vendor] });
      if (!listed.ok) throw new Error(listed.error);
    }
  }, { mode, language, origin, vendors });
}

/** What Settings hold about the model of new chats. */
const inSettings = (page: Page) => page.evaluate(async () => {
  const { llm, activeChatModel } = await (window as unknown as { aveApi: AveApi }).aveApi.getSettings();
  return { provider: llm.provider, model: llm.vendors[llm.provider]?.model, light: llm.vendors.lmstudio?.model, active: activeChatModel };
});

function composer(page: Page) {
  const trigger = page.locator(`${MAIN}[data-testid="iab-status-model"]`);
  const input = page.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
  return {
    trigger,
    pick: async (row: string, model: string) => {
      const list = page.getByTestId("model-picker-list").last();
      await list.getByTestId(`model-picker-tab:api:${row}`).click();
      await list.getByRole("option").filter({ hasText: model }).first().click();
      await expect(page.getByTestId("model-quick-picker")).toHaveCount(0);
    },
    send: async (text: string) => {
      const before = asked.length;
      await input.fill(text);
      await input.press("Enter");
      await expect.poll(() => asked.length).toBe(before + 1);
      await expect(page.locator(`${MAIN}[data-testid="composer-send-button"]`)).toBeVisible();
    },
  };
}

const shooter = (page: Page, testInfo: TestInfo, suffix: string) => async (name: string) => {
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => (document.body.textContent ?? "").match(/\bmodelPick\.\w+/gu))).toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath(`${name}-${suffix}.png`) });
};

const stubFolderDialog = (app: ElectronApplication, folder: string) => app.evaluate(({ dialog }, path) => {
  Object.assign(dialog, { showOpenDialog: async () => ({ canceled: false, filePaths: [path] }) });
}, folder);

/** The picker's corner in every frame from the click until it is gone. */
const cornersWhileClosing = async (page: Page, click: () => Promise<void>): Promise<number[]> => {
  await page.evaluate(() => {
    const seen: number[] = [];
    Object.assign(window, { pickerLeft: seen });
    const look = () => {
      const card = document.querySelector('[data-testid="model-quick-picker"]')?.parentElement;
      if (!card) return;
      seen.push(Math.round(card.getBoundingClientRect().left));
      requestAnimationFrame(look);
    };
    look();
  });
  await click();
  await expect(page.getByTestId("model-quick-picker")).toHaveCount(0);
  return page.evaluate(() => (window as unknown as { pickerLeft: number[] }).pickerLeft);
};

const LOOKS = [{ mode: "light", language: "ko", width: 1280 }, { mode: "dark", language: "en", width: 620 }] as const;

test.describe("with a model in Settings", () => {
  test.use({ seedApiKey: false, seedLlmProvider: "openai-compatible", seedLlmVendors: { "openai-compatible": { model: DEFAULT }, lmstudio: { model: "other-model" } } });

  for (const { mode, language, width } of LOOKS) {
    test(`a pick stays in its conversation (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page, userDataDir, tempHome, aveHome }, testInfo) => {
      test.setTimeout(240_000);
      const t = makeTestT(language);
      await connect(page, mode, language, ["openai-compatible", "lmstudio"]);
      await setWindowSize(app, width, 860);
      const shot = shooter(page, testInfo, `${mode}-${language}-${width}`);
      const { trigger, pick, send } = composer(page);
      await expect(trigger).toContainText(DEFAULT);
      const settings = await inSettings(page);

      // An empty chat: the pick is its own, and the picker says what new chats start with.
      await trigger.click();
      await expect(page.getByTestId("model-picker-scope")).toContainText(t("modelPick.newChats"));
      await shot("1-picker");
      await pick("lmstudio", PICKED);
      await expect(trigger).toContainText(PICKED);
      expect(await inSettings(page)).toEqual(settings);
      await shot("2-picked");

      // Its project is chosen afterwards.
      const folder = join(tempHome, "sample-project");
      mkdirSync(folder, { recursive: true });
      await stubFolderDialog(app, folder);
      const project = page.locator('[data-testid="composer-project-selector-trigger"]:visible');
      await project.click();
      await page.getByTestId("composer-project-selector-add").click();
      await expect(project).toContainText("sample-project");
      await expect(trigger).toContainText(PICKED);
      await send("Rename this file.");
      expect(asked).toEqual([PICKED]);

      // The next chat starts with the model in Settings.
      await page.getByTestId("sidebar-new-chat").click();
      await expect(trigger).toContainText(DEFAULT);
      await send("Look at this one.");
      expect(asked).toEqual([PICKED, DEFAULT]);
      expect(await inSettings(page)).toEqual(settings);

      await trigger.click();
      const corners = await cornersWhileClosing(page, () => page.getByTestId("model-picker-scope-settings").click());
      expect(new Set(corners).size, corners.join()).toBe(1);
      await expect(page.locator('[data-settings-section="llm-model-chooser"]')).toBeVisible();
      await expect(page.getByTestId("model-quick-picker")).toHaveCount(0);
      await shot("3-settings");

      await app.close();
      const mainEntry = resolve("dist/src/main/main.js");
      const reopened = await launchElectron({
        args: [mainEntry, `--user-data-dir=${userDataDir}`],
        env: buildIsolatedElectronEnv({ HOME: tempHome, USERPROFILE: tempHome, AVE_HOME: aveHome, AVE_DEV: "1", AVE_E2E: "1", AVE_MAIN_ENTRY: mainEntry, NODE_ENV: "test", ELECTRON_DISABLE_SECURITY_WARNINGS: "1" }),
        timeout: 30_000,
      });
      try {
        const next = await reopened.firstWindow();
        await next.getByTestId("main-toolbar").first().waitFor({ state: "visible", timeout: 60_000 });
        await setWindowSize(reopened, 1280, 860);
        await next.getByText("Rename this file.").first().click();
        const after = composer(next);
        await expect(after.trigger).toContainText(PICKED);
        await after.send("And this one.");
        expect(asked.at(-1)).toBe(PICKED);
        expect(await inSettings(next)).toEqual(settings);
      } finally {
        await reopened.close();
      }
    });
  }
});

test.describe("without a model in Settings", () => {
  test.use({ seedApiKey: false });

  for (const { mode, language, width } of LOOKS) {
    test(`the first pick is for new chats too (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page }, testInfo) => {
      const t = makeTestT(language);
      await connect(page, mode, language, ["lmstudio"]);
      await setWindowSize(app, width, 860);
      const shot = shooter(page, testInfo, `${mode}-${language}-${width}`);
      const { trigger, pick, send } = composer(page);
      await expect.poll(async () => (await inSettings(page)).active?.kind).toBe("none");
      await trigger.click();
      await expect(page.getByTestId("model-picker-scope")).toHaveText(t("modelPick.newChatsToo"));
      await shot("4-first-pick");
      await pick("lmstudio", PICKED);
      await expect(trigger).toContainText(PICKED);
      expect(await inSettings(page)).toMatchObject({ provider: "lmstudio", model: PICKED, active: { kind: "api", vendor: "lmstudio" } });
      await send("Rename this file.");
      await page.getByTestId("sidebar-new-chat").click();
      await expect(trigger).toContainText(PICKED);
      await send("Look at this one.");
      expect(asked).toEqual([PICKED, PICKED]);
    });
  }
});
