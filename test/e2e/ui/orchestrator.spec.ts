// The choice of a model by task in the real app: set up from the composer, judged, moved up, changed by a click and reopened.
// Loopback servers play two chat vendors and the judge; no real provider is asked.
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { isRefusedChatHistory } from "../../../src/shared/chat-history-types.js";
import { TEST_IDS, testIdSelector } from "../../../src/shared/test-ids.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { expect, test } from "./fixtures.js";
import { makeTestT } from "./i18n.js";
import { openInlineSettings } from "./inline-settings.js";
import { setWindowSize } from "./seeded-electron.js";

const MAIN = '[data-composer-surface="main"] ';
const HARD = "heavy-model";
const EASY = "light-model";
const JUDGE = "tiny-judge";

test.use({ seedApiKey: false, seedLlmProvider: "openai-compatible", seedLlmVendors: { "openai-compatible": { model: HARD }, lmstudio: { model: EASY } } });

type ChatRequest = { path: string; model: string; task: string };
/** What the parent hands to sub-agents, all in one round. */
const TASKS = ["List the files with the old name.", "Redesign the storage layer.", "Count the tests."];
let server: Server;
/** The easy vendor alone, so it can be closed. */
let easyServer: Server;
let origin = "";
let easyOrigin = "";
const chats: ChatRequest[] = [];
const judged: string[] = [];

test.beforeAll(async () => {
  const answer: RequestListener = async (request, response) => {
    const json = (body: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    const path = request.url?.split("?")[0] ?? "";
    if (request.method === "GET") {
      if (path === "/v1/models") json({ data: [{ id: HARD, supported_output_modalities: ["text"] }, { id: JUDGE, supported_output_modalities: ["decisions"] }] });
      else if (path === "/easy/v1/models") json({ data: [{ id: EASY }] });
      else response.writeHead(404).end();
      return;
    }
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const body = JSON.parse(text) as { model: string; tools?: unknown[]; messages?: { role: string; content?: unknown }[]; state?: unknown; questions?: Record<string, unknown> };
    if (body.questions) {
      const state = typeof body.state === "string" ? body.state : JSON.stringify(body.state);
      const ids = Object.keys(body.questions);
      if (ids.includes("easy") || ids.includes("harder")) judged.push(state);
      const yes = (id: string) => id === "easy" ? !/redesign/iu.test(state) : id === "wrong" ? /wrong/iu.test(state) : id !== "harder";
      json({ model: JUDGE, answers: Object.fromEntries(ids.map((id) => [id, { type: "noul", noul: yes(id) ? 0.96 : 0.04 }])), usage: { input_tokens: 90, output_tokens: 2 } });
      return;
    }
    const said = body.messages?.filter(({ role }) => role === "user").map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)) ?? [];
    const task = TASKS.find((known) => said.some((message) => message.includes(known))) ?? "";
    if (body.tools?.length) chats.push({ path, model: body.model, task });
    const chunk = (delta: object, finish: string | null) => ({ id: "c", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
    const content = body.model === EASY ? "Renamed the file." : "Looked at it again and corrected it.";
    response.writeHead(200, { "content-type": "text/event-stream" });
    const delegates = !task && body.tools?.length && /Hand this out/u.test(said.at(-1) ?? "") && body.messages?.at(-1)?.role !== "tool";
    const parts = delegates
      ? [chunk({ role: "assistant", tool_calls: TASKS.map((instructions, index) => ({
        index, id: `call-${chats.length}-${index}`, type: "function",
        function: { name: "agent_spawn", arguments: JSON.stringify({ title: instructions.slice(0, -1), instructions }) },
      })) }, null), chunk({}, "tool_calls")]
      : [chunk({ role: "assistant", content }, null), chunk({}, "stop")];
    for (const part of parts) response.write(`data: ${JSON.stringify(part)}\n\n`);
    response.end("data: [DONE]\n\n");
  };
  const open = async (opened: Server) => {
    await new Promise<void>((resolve) => opened.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(opened.address() as AddressInfo).port}`;
  };
  server = createServer(answer);
  easyServer = createServer(answer);
  origin = await open(server);
  easyOrigin = await open(easyServer);
});
const close = async (opened: Server) => { opened.closeAllConnections(); await new Promise((resolve) => opened.close(resolve)); };
test.afterAll(async () => { await close(server); if (easyServer.listening) await close(easyServer); });
test.beforeEach(() => { chats.length = 0; judged.length = 0; });

async function connect(page: Page, mode: "light" | "dark", language: "ko" | "en") {
  await page.evaluate(async ({ mode, language, origin, easyOrigin }) => {
    const api = (window as unknown as { aveApi: AveApi }).aveApi;
    const saved = await api.updateSettings({
      appearance: { mode, language },
      llm: { vendors: { "openai-compatible": { baseUrl: `${origin}/v1` }, lmstudio: { baseUrl: `${easyOrigin}/easy/v1` } } },
    } as never);
    if ("ok" in saved && saved.ok === false) throw new Error(saved.error);
    await api.setApiKey("openai-compatible", "sk-e2e-not-a-real-key");
    for (const local of [{ vendor: "openai-compatible", baseUrl: `${origin}/v1` }, { vendor: "lmstudio", baseUrl: `${easyOrigin}/easy/v1` }] as const) {
      const listed = await api.listLlmModels(local);
      if (!listed.ok) throw new Error(listed.error);
    }
  }, { mode, language, origin, easyOrigin });
}

for (const { mode, language, width } of [
  { mode: "light", language: "ko", width: 1280 },
  { mode: "dark", language: "en", width: 620 },
] as const) {
  test(`a new conversation gets its model by its task (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page }, testInfo) => {
    const t = makeTestT(language);
    await connect(page, mode, language);
    await setWindowSize(app, width, 860);
    const shot = async (name: string) => {
      await page.waitForTimeout(400);
      // A key without its text would show as the key itself.
      expect(await page.evaluate(() => (document.body.textContent ?? "").match(/\b(?:agentSetup|modelPick|gettingStarted)\.\w+/gu))).toBeNull();
      await page.screenshot({ path: testInfo.outputPath(`${name}-${mode}-${language}-${width}.png`) });
    };
    const trigger = page.locator(`${MAIN}[data-testid="iab-status-model"]`);
    const input = page.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
    const lines = page.getByTestId("model-pick-line");
    const send = async (text: string, turns: number) => {
      await input.fill(text);
      await input.press("Enter");
      await expect.poll(() => chats.length).toBe(turns);
      await expect(page.locator(`${MAIN}[data-testid="composer-send-button"]`)).toBeVisible();
    };

    // Set up in the composer.
    await expect(trigger).toContainText(HARD);
    await trigger.click();
    const auto = page.getByRole("option", { name: new RegExp(`^${t("modelPick.auto")}`) });
    await expect(auto).toContainText(t("modelPick.autoSetUp"));
    await shot("1-auto-row");
    await auto.click();
    const setup = page.getByTestId("orchestrator-setup");
    await setup.getByTestId("agent-setup-easy").click();
    const list = page.getByTestId("model-picker-list").last();
    await list.getByTestId("model-picker-tab:api:lmstudio").click();
    await list.getByRole("option").filter({ hasText: EASY }).first().click();
    await expect(setup.getByTestId("agent-setup-easy")).toContainText(EASY);
    await setup.getByTestId("agent-setup-judge").click();
    await list.getByTestId("model-picker-tab:api:openai-compatible").click();
    await expect(list.getByRole("option").filter({ hasText: HARD })).toHaveCount(0);
    await list.getByRole("option").filter({ hasText: JUDGE }).click();
    await expect(setup.getByTestId("agent-setup-confirm")).toBeDisabled();
    await shot("2-consent");
    await setup.getByRole("radio", { name: t("agentSetup.runsHere") }).click();
    await setup.getByTestId("agent-setup-confirm").click();
    await expect(setup).toContainText(t("agentSetup.isOn"));
    await shot("3-set-up");
    await setup.getByRole("button", { name: t("agentSetup.done") }).click();
    await expect(setup).toHaveCount(0);

    // Easy: the other vendor answers, and the reasoning control is that vendor's.
    await send("Rename this file.", 1);
    expect(chats[0]).toMatchObject({ path: "/easy/v1/chat/completions", model: EASY });
    await expect(lines).toHaveAttribute("data-reason", "easy");
    await expect(trigger).toContainText(EASY);
    const opened = await page.evaluate(async () => await (window as unknown as { aveApi: AveApi }).aveApi.chatGetHistory());
    if (isRefusedChatHistory(opened)) throw new Error("the open conversation could not be read");
    await lines.getByRole("button", { name: t("modelPick.why") }).click();
    await expect(page.getByTestId("model-pick-details")).toContainText(JUDGE);
    await shot("4-easy");
    const levels = () => page.evaluate(async () => {
      const { vendors } = (await (window as unknown as { aveApi: AveApi }).aveApi.getSettings()).llm;
      const of = (vendor: "lmstudio" | "openai-compatible") => [vendors[vendor]?.enableThinking, vendors[vendor]?.thinkingBudgetTokens];
      return { easy: of("lmstudio"), hard: of("openai-compatible") };
    });
    const before = await levels();
    await trigger.click();
    const range = page.getByTestId("reasoning-range");
    await expect(range).toBeVisible();
    await range.focus();
    await page.keyboard.press("End");
    await expect.poll(async () => JSON.stringify((await levels()).easy)).not.toBe(JSON.stringify(before.easy));
    expect((await levels()).hard).toEqual(before.hard);
    await shot("5-reasoning");
    await page.keyboard.press("Escape");

    // Moved up by the next message, then given back by a click.
    await send("That was wrong.", 2);
    expect(chats[1]).toMatchObject({ path: "/v1/chat/completions", model: HARD });
    await expect(lines.last()).toHaveAttribute("data-reason", "answer-was-wrong");
    await shot("6-moved-up");
    await lines.last().getByTestId("model-pick-change").click();
    await expect(trigger).toContainText(EASY);
    await shot("7-changed-by-click");
    await send("Thanks.", 3);
    expect(chats[2]).toMatchObject({ model: EASY });
    expect(judged).toHaveLength(2);

    // Another conversation, a hard one. `Settings` never changed.
    if (width < 700) await setWindowSize(app, 1280, 860);
    await page.getByTestId("sidebar-new-chat").click();
    await expect(lines).toHaveCount(0);
    await expect(trigger).toContainText(t("modelPick.automatic"));
    await send("Redesign the storage layer.", 4);
    expect(chats[3]).toMatchObject({ model: HARD });
    await expect(lines).toHaveAttribute("data-reason", "hard");
    await shot("8-hard");

    // The easy vendor's server is closed: the hard model answers at once, and the line alone says so.
    await page.getByTestId("sidebar-new-chat").click();
    await expect(lines).toHaveCount(0);
    await close(easyServer);
    const sentAt = Date.now();
    await send("Rename that file.", 5);
    expect(Date.now() - sentAt).toBeLessThan(4_000);
    expect(chats[4]).toMatchObject({ model: HARD });
    await expect(lines).toHaveCount(2);
    await expect(lines.last()).toHaveAttribute("data-reason", "easy-unavailable");
    await shot("9-easy-closed");
    await new Promise<void>((resolve) => easyServer.listen(Number(new URL(easyOrigin).port), "127.0.0.1", resolve));
    expect(await page.evaluate(async () => (await (window as unknown as { aveApi: AveApi }).aveApi.getSettings()).llm.provider)).toBe("openai-compatible");

    // A new renderer that knows nothing of it. (The way back from disk is orchestrator.test.ts.)
    await page.reload();
    await page.getByTestId(`sidebar-session-${opened.sessionId}`).click();
    await expect(lines.last()).toHaveAttribute("data-reason", "answer-was-wrong");
    await expect(trigger).toContainText(EASY);
    await shot("10-reopened");
    await send("One more.", 6);
    expect(chats[5]).toMatchObject({ model: EASY });
  });

  test(`sub-agents get their model by their task (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page }, testInfo) => {
    const t = makeTestT(language);
    await connect(page, mode, language);
    await setWindowSize(app, width, 860);
    const shot = async (name: string) => {
      await page.waitForTimeout(400);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${mode}-${language}-${width}.png`) });
    };
    await page.locator(`${MAIN}[data-testid="iab-status-model"]`).click();
    await page.getByRole("option", { name: new RegExp(`^${t("modelPick.auto")}`) }).click();
    const setup = page.getByTestId("orchestrator-setup");
    const list = page.getByTestId("model-picker-list").last();
    await setup.getByTestId("agent-setup-easy").click();
    await list.getByTestId("model-picker-tab:api:lmstudio").click();
    await list.getByRole("option").filter({ hasText: EASY }).first().click();
    await setup.getByTestId("agent-setup-judge").click();
    await list.getByTestId("model-picker-tab:api:openai-compatible").click();
    await list.getByRole("option").filter({ hasText: JUDGE }).click();
    await setup.getByRole("radio", { name: t("agentSetup.runsHere") }).click();
    await setup.getByTestId("agent-setup-confirm").click();
    await setup.getByRole("button", { name: t("agentSetup.done") }).click();

    const input = page.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
    const handOut = async () => {
      await input.fill("Hand this out, then redesign the rest.");
      await input.press("Enter");
      // Each start asks as it does on any model.
      const approve = page.getByTestId(TEST_IDS.approvalDock).first().getByTestId(TEST_IDS.approveButton);
      const before = chats.filter(({ task }) => task !== "").length;
      await expect.poll(async () => {
        if (await approve.isVisible()) await approve.click({ timeout: 1_000 }).catch(() => undefined);
        return chats.filter(({ task }) => task !== "").length;
      }, { timeout: 45_000 }).toBe(before + TASKS.length);
    };
    const ranOn = (task: string) => chats.filter((chat) => chat.task === task).map(({ model }) => model);
    await handOut();
    await expect.poll(() => TASKS.map(ranOn), { timeout: 30_000 }).toEqual([[EASY], [HARD], [EASY]]);
    // The judge read each task alone.
    expect(judged.map((state) => JSON.parse(state) as unknown)).toEqual(expect.arrayContaining(TASKS.map((message) => ({ message }))));
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    const rows = page.getByTestId("chat-side-panel-subagent-row");
    await expect(rows).toHaveCount(3);
    for (const [index, model] of [EASY, HARD, EASY].entries()) {
      await expect(rows.filter({ hasText: TASKS[index]?.slice(0, -1) }).getByTestId("chat-side-panel-subagent-model")).toHaveText(model);
    }
    await rows.filter({ hasText: "List the files" }).click();
    const line = page.getByTestId("chat-side-panel-subagent-transcript").getByTestId("model-pick-line");
    await expect(line).toHaveAttribute("data-reason", "easy");
    await shot("sub-1-rows");

    // The next ones stay on the hard model, and are not judged.
    await line.getByRole("button", { name: t("modelPick.subAgent.keepHard", { model: HARD }) }).click();
    await expect(line.getByRole("button", { name: t("modelPick.subAgent.byTask") })).toBeVisible();
    await expect(page.locator(`${MAIN}[data-testid="composer-send-button"]`)).toBeVisible();
    const asked = judged.length;
    await handOut();
    await expect.poll(() => TASKS.map((task) => ranOn(task).at(-1)), { timeout: 30_000 }).toEqual([HARD, HARD, HARD]);
    expect(judged.slice(asked).filter((state) => TASKS.some((task) => state.includes(task)))).toEqual([]);
    await expect(rows).toHaveCount(6);
    await shot("sub-2-next-on-hard");

    // A model picked for the conversation covers its sub-agents.
    await expect(page.locator(`${MAIN}[data-testid="composer-send-button"]`)).toBeVisible();
    await page.locator(`${MAIN}[data-testid="iab-status-model"]`).click();
    await list.getByTestId("model-picker-tab:api:lmstudio").click();
    // The row "Auto" names the easy model too.
    await list.getByRole("option").filter({ hasText: EASY }).last().click();
    await expect(page.locator(`${MAIN}[data-testid="iab-status-model"]`)).toContainText(EASY);
    await handOut();
    await expect.poll(() => TASKS.map((task) => ranOn(task).at(-1)), { timeout: 30_000 }).toEqual([EASY, EASY, EASY]);
    expect(judged.slice(asked).filter((state) => TASKS.some((task) => state.includes(task)))).toEqual([]);
    await rows.last().click();
    await expect(line).toHaveText(t("modelPick.subAgent.picked", { model: EASY }));
    await shot("sub-3-picked");
  });

  test(`the guide offers the choice by task (${mode}, ${language}, ${width})`, async ({ app, mainWindow }, testInfo) => {
    const t = makeTestT(language);
    await connect(mainWindow, mode, language);
    const page = await openInlineSettings(app, mainWindow, "getting-started");
    await setWindowSize(app, width, 860);
    if (width < 700) await page.locator('[role="tab"][id$="trigger-getting-started"]').click();
    const step = page.getByText(t("gettingStarted.modelByTaskTitle"));
    await step.scrollIntoViewIfNeeded();
    await expect(step).toBeVisible();
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath(`guide-${mode}-${language}-${width}.png`) });
    await page.getByRole("button", { name: t("agentSetup.openPage") }).click();
    await expect(page.locator('[data-settings-panel="agent-setup"]')).toBeVisible();
  });

}

for (const { mode, language, width } of [
  { mode: "light", language: "ko", width: 1280 },
  { mode: "dark", language: "ko", width: 1280 },
  { mode: "light", language: "en", width: 620 },
  { mode: "dark", language: "en", width: 620 },
] as const) {
  test(`the page Agent setup (${mode}, ${language}, ${width})`, async ({ app, mainWindow }, testInfo) => {
    const t = makeTestT(language);
    await connect(mainWindow, mode, language);
    const page = await openInlineSettings(app, mainWindow, "agent-setup");
    await setWindowSize(app, width, 860);
    const panel = page.locator('[data-settings-panel="agent-setup"]');
    const shot = async (name: string) => {
      await page.waitForTimeout(400);
      expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await panel.textContent()).not.toMatch(/\b(?:agentSetup|modelPick)\.\w+/u);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${mode}-${language}-${width}.png`) });
    };
    // The narrow page starts with the list of pages.
    if (width < 700) await page.locator('[role="tab"][id$="trigger-agent-setup"]').click();
    await expect(panel.getByTestId("agent-setup-same")).toHaveAttribute("aria-checked", "true");
    await shot("page-1-off");
    await panel.getByTestId("agent-setup-easy").click();
    const list = page.getByTestId("model-picker-list").last();
    await list.getByTestId("model-picker-tab:api:lmstudio").click();
    await list.getByRole("option").filter({ hasText: EASY }).first().click();
    await expect(panel.getByTestId("agent-setup-easy")).toContainText(EASY);
    await panel.getByTestId("agent-setup-by-task").click();
    // The one thing missing opens by itself.
    await list.getByTestId("model-picker-tab:api:openai-compatible").click();
    await shot("page-2-judge-list");
    await list.getByRole("option").filter({ hasText: JUDGE }).click();
    await shot("page-3-consent");
    // Not on this computer: only with the person's agreement to the address.
    await panel.getByRole("radio", { name: new RegExp(origin.replace("http://", "")) }).click();
    await panel.getByTestId("agent-setup-confirm").click();
    await expect(panel).toContainText(t("agentSetup.isOn"));
    await panel.getByTestId("agent-setup-check").click();
    await expect(panel.getByText(t("agentSetup.answered", { seconds: "0.0" }))).toBeVisible();
    await shot("page-4-on");
    await panel.getByTestId("idle-memory-consolidation-toggle").scrollIntoViewIfNeeded();
    await shot("page-5-background");
    await panel.getByTestId("agent-setup-remove").click();
    await expect(panel.getByTestId("agent-setup-same")).toHaveAttribute("aria-checked", "true");
    expect(chats).toHaveLength(0);
  });
}
