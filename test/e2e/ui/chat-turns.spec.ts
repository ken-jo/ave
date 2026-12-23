import { test, expect, type Locator, type Page } from "@playwright/test";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { TEST_IDS, chatSidePanelLauncherTestId } from "../../../src/shared/test-ids.js";
import { makeTestT } from "./i18n.js";
import {
  buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron,
} from "./seeded-electron.js";

const MODEL = "chat-turns-model";
const t = makeTestT("en");

interface HeldAnswer {
  prompt: string;
  /** Resolves once the app has dropped the request, as Stop does. */
  dropped: Promise<void>;
  say(text: string): void;
  finish(): void;
}

/** A loopback model whose answers the test speaks one part at a time, so it can look at the window in the middle of a turn. */
async function startSpokenModel() {
  const answers: HeldAnswer[] = [];
  const speak = (response: ServerResponse, delta: Record<string, string>, finish: string | null) => {
    response.write(`data: ${JSON.stringify({ id: "spoken", object: "chat.completion.chunk", created: 0, model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  };
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      tools?: unknown[]; messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
    };
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const end = () => { speak(response, {}, "stop"); response.end("data: [DONE]\n\n"); };
    // Titles and suggestions offer no tools and are not the turn under test.
    if (!body.tools?.length) { speak(response, { content: "ok" }, null); end(); return; }
    const content = body.messages.findLast((message) => message.role === "user")?.content;
    const prompt = Array.isArray(content) ? content.find((part) => part.type === "text")?.text : content;
    response.flushHeaders();
    answers.push({
      prompt: prompt ?? "",
      dropped: new Promise((resolve) => response.once("close", resolve)),
      say: (text) => { speak(response, { content: text }, null); },
      finish: end,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    answers,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    /** The `index`th request the app made for `prompt`. */
    async answer(prompt: string, index = 0): Promise<HeldAnswer> {
      const found = () => answers.filter((answer) => answer.prompt === prompt)[index];
      await expect.poll(() => found() !== undefined, { timeout: 30_000 }).toBe(true);
      const held = found();
      if (!held) throw new Error(`No model request for ${prompt}`);
      return held;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const composerOf = (scope: Page | Locator, surface: "main" | "side" = "main") =>
  scope.locator(`[data-composer-surface="${surface}"][data-testid="${TEST_IDS.composerTextarea}"]`);
const send = async (scope: Locator, text: string, surface: "main" | "side" = "main") => {
  await composerOf(scope, surface).fill(text);
  await composerOf(scope, surface).press("Enter");
};

test("chats stream, stop, edit, retry and run beside each other through the real app", async () => {
  test.setTimeout(240_000);
  const model = await startSpokenModel();
  const settings = buildLlmSettings("openai-compatible", MODEL);
  settings.appearance = buildE2eBaseSettings(true, "en").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  let ctx: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    ctx = await launchSeededElectron({ sessionTitle: "Chat turns", settings, historyRows: [] });
    const { app, page } = ctx;
    await page.evaluate(async () => { await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-chat-turns"); });
    await setWindowSize(app, 1440, 860, page);
    const main = page.getByTestId("pane-cell:main");
    const running = (scope: Locator) => scope.getByTestId("composer-cancel-button");

    await test.step("an answer appears while it streams, in order", async () => {
      await send(main, "Stream this");
      const answer = await model.answer("Stream this");
      answer.say("alpha ");
      await expect(main.getByText("alpha", { exact: true })).toBeVisible();
      await expect(running(main)).toBeVisible();
      answer.say("beta ");
      answer.say("gamma");
      await expect(main.getByText("alpha beta gamma", { exact: true })).toBeVisible();
      answer.finish();
      await expect(running(main)).toHaveCount(0);
    });

    await test.step("an edited message replaces the turn it started", async () => {
      const row = main.getByTestId("user-message-bubble").filter({ hasText: "Stream this" });
      await row.hover();
      await main.locator('[data-testid="user-message-actions"] button:has(svg.lucide-pencil)').click();
      await main.getByTestId("user-message-editor").locator("textarea").fill("Edited question");
      await main.getByTestId("user-message-editor-save").click();
      const answer = await model.answer("Edited question");
      answer.say("edited answer");
      answer.finish();
      await expect(main.getByText("edited answer", { exact: true })).toBeVisible();
      await expect(running(main)).toHaveCount(0);
      await expect(main.getByTestId("user-message-bubble")).toHaveText([/Edited question/u]);
      await expect(main.getByText("alpha beta gamma", { exact: true })).toHaveCount(0);
    });

    await test.step("Retry asks the same question again and keeps one answer", async () => {
      await main.getByText("edited answer", { exact: true }).hover();
      await main.getByRole("button", { name: t("turnActionBar.retryButton") }).last().click();
      const answer = await model.answer("Edited question", 1);
      answer.say("second answer");
      answer.finish();
      await expect(main.getByText("second answer", { exact: true })).toBeVisible();
      await expect(running(main)).toHaveCount(0);
      await expect(main.getByText("edited answer", { exact: true })).toHaveCount(0);
      await expect(main.getByTestId("user-message-bubble")).toHaveText([/Edited question/u]);
    });

    await test.step("Stop ends one chat in mid-answer while the one beside it goes on", async () => {
      await main.getByTestId("pane-split").click();
      await page.getByTestId("pane-split-row").click();
      const beside = page.locator('[data-testid^="pane-cell:"]:not([data-testid="pane-cell:main"])');
      await send(main, "Stop me");
      await send(beside, "Keep going");
      const [stopped, kept] = [await model.answer("Stop me"), await model.answer("Keep going")];
      stopped.say("half an answer");
      kept.say("first half, ");
      await expect(main.getByText("half an answer", { exact: true })).toBeVisible();
      await expect(beside.getByText("first half,", { exact: true })).toBeVisible();
      await running(main).click();
      await stopped.dropped;
      await expect(running(main)).toHaveCount(0);
      await expect(main.getByText("half an answer", { exact: true })).toBeVisible();
      await expect(running(beside)).toBeVisible();
      kept.say("second half");
      kept.finish();
      await expect(beside.getByText("first half, second half", { exact: true })).toBeVisible();
      await expect(running(beside)).toHaveCount(0);
      await expect(main.getByText("second half")).toHaveCount(0);
    });

    await test.step("the side chat streams, stops and answers the next message", async () => {
      await page.getByTestId(TEST_IDS.panePanelToggle).first().click();
      await page.getByTestId(chatSidePanelLauncherTestId("side-chat")).first().click();
      const side = page.getByTestId("side-chat-view");
      await send(side, "Side question", "side");
      const stopped = await model.answer("Side question");
      stopped.say("side half");
      await expect(side.getByText("side half", { exact: true })).toBeVisible();
      await side.getByTestId("composer-cancel-button").click();
      await stopped.dropped;
      await expect(side.getByTestId("composer-cancel-button")).toHaveCount(0);
      await send(side, "Side again", "side");
      const answer = await model.answer("Side again");
      answer.say("side whole");
      answer.finish();
      await expect(side.getByText("side whole", { exact: true })).toBeVisible();
      await expect(main.getByTestId("chat-main-column").getByText("side whole")).toHaveCount(0);
    });
  } finally {
    if (ctx) await teardownSeededElectron(ctx, { terminate: true });
    await model.close();
  }
});
