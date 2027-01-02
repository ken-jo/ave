import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAIN_ENTRY, buildE2eBaseSettings, buildE2eSecrets, buildIsolatedElectronEnv, buildLlmSettings, builtMainExists, launchElectron,
  launchSeededElectron, teardownSeededElectron,
} from "./seeded-electron.js";
import { e2eSettingsFile } from "./settings-file.js";

/** A loopback model that answers every request with `answer` and records the tool names each request offered. */
async function startOfferRecorder(answer: string): Promise<{ server: Server; baseUrl: string; offers: string[][] }> {
  const offers: string[][] = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "offer-e2e-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: Array<{ function?: { name?: string } }> };
    if (body.tools?.length) offers.push(body.tools.map((tool) => tool.function?.name ?? ""));
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [delta, finish] of [[{ role: "assistant", content: answer }, null], [{}, "stop"]] as const) {
      response.write(`data: ${JSON.stringify({ id: "offer", object: "chat.completion.chunk", created: 0, model: "offer-e2e-model",
        choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, offers };
}

function settingsFor(baseUrl: string, layout?: Record<string, unknown>): Record<string, unknown> {
  const settings = buildLlmSettings("openai-compatible", "offer-e2e-model");
  settings.appearance = buildE2eBaseSettings(true, "en").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = baseUrl;
  if (layout) settings.system = { ...(settings.system as Record<string, unknown> | undefined), mainLayout: layout };
  return settings;
}

test("a conversation without a bound terminal pane is not offered terminal_run", async () => {
  test.setTimeout(180_000);
  expect(builtMainExists()).toBe(true);
  const model = await startOfferRecorder("No terminal here.");
  let ctx: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    ctx = await launchSeededElectron({ sessionTitle: "Terminal offer", settings: settingsFor(model.baseUrl), historyRows: [] });
    await ctx.page.evaluate(async () => { await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-terminal-offer"); });
    const composer = ctx.page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]');
    await composer.fill("Run the tests.");
    await composer.press("Enter");
    await expect(ctx.page.getByText("No terminal here.")).toBeVisible({ timeout: 90_000 });
    expect(model.offers.length).toBeGreaterThan(0);
    for (const offered of model.offers) {
      // The conversation's own shell is offered; the host-terminal tool, which needs a bound pane, is not.
      expect(offered).toContain("read_file");
      expect(offered).not.toContain("terminal_run");
    }
  } finally {
    if (ctx) await teardownSeededElectron(ctx, { terminate: true });
    await new Promise<void>((resolve) => { model.server.closeAllConnections(); model.server.close(() => resolve()); });
  }
});

test("a pane chat bound to its terminal is offered terminal_run", async () => {
  test.setTimeout(180_000);
  expect(builtMainExists()).toBe(true);
  const model = await startOfferRecorder("Terminal is here.");
  // The seeded layout of pane-chat-routing.spec.ts: a workspace terminal and a pane chat bound to it.
  const root = mkdtempSync(join(tmpdir(), "ave-terminal-offer-"));
  const userData = join(root, "user-data");
  const home = join(root, "home");
  const featureHome = join(home, ".ave");
  const tabId = "terminal:abcd1234-1";
  const parentId = "e2000000-bb11-4cc2-8dd3-eeeeeeeeeeee";
  const sideId = "a2000000-bb11-4cc2-8dd3-eeeeeeeeeeee";
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  try {
    mkdirSync(userData, { recursive: true });
    mkdirSync(join(featureHome, "sessions"), { recursive: true });
    mkdirSync(join(featureHome, "side-chat", "sessions"), { recursive: true });
    mkdirSync(join(featureHome, "workspace"), { recursive: true });
    const terminal = { kind: "terminal", tabId, ordinal: 1, cwd: null, url: null, projectRoot: realpathSync(join(featureHome, "workspace")) };
    writeFileSync(e2eSettingsFile(featureHome), JSON.stringify(settingsFor(model.baseUrl, {
      version: 2, tree: { kind: "leaf", chatGroupId: "main" }, focusedId: "main",
      surfaces: { main: terminal }, openSurfaces: [terminal], panelOpenIds: [], thumbnailOpenIds: [], sideTabs: {},
    })));
    writeFileSync(join(userData, "ave-secrets.json"), JSON.stringify(buildE2eSecrets()), { mode: 0o600 });
    writeFileSync(join(featureHome, "sessions", `${parentId}.jsonl`), `${JSON.stringify({ role: "user", content: "Parent conversation" })}
`);
    writeFileSync(join(featureHome, "sessions", `${parentId}.meta.json`), JSON.stringify({ title: "Parent conversation" }));
    writeFileSync(join(featureHome, "sessions", ".active-session.json"), JSON.stringify({
      mainActiveMode: "resume", mainActiveSessionId: parentId, updatedAt: new Date().toISOString(),
    }));
    writeFileSync(join(featureHome, "side-chat", "sessions", `${sideId}.jsonl`), `${JSON.stringify({ role: "user", content: "Inspect this terminal" })}
`);
    writeFileSync(join(featureHome, "side-chat", "sessions", `${sideId}.meta.json`), JSON.stringify({
      sessionKind: "main", title: "Terminal conversation", paneTabId: tabId, originSessionId: parentId,
    }));
    app = await launchElectron({
      args: [MAIN_ENTRY, `--user-data-dir=${userData}`, "--no-sandbox"],
      env: buildIsolatedElectronEnv({ HOME: home, USERPROFILE: home, AVE_HOME: featureHome, AVE_DEV: "1", AVE_E2E: "1", NODE_ENV: "test" }),
    });
    page = await app.firstWindow();
    await expect(page.getByTestId("main-toolbar").first()).toBeVisible({ timeout: 60_000 });
    await page.evaluate(async () => { await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-terminal-offer"); });
    await page.getByTestId(`sidebar-surface-${tabId}`).click();
    await page.getByTestId(`sidebar-session-${sideId}`).click();
    const paneChat = page.locator(`[data-testid="pane-chat"][data-tab-id="${tabId}"]`);
    await expect(paneChat).toBeVisible({ timeout: 30_000 });
    const composer = paneChat.locator('[data-testid="composer-textarea"]');
    await composer.fill("Run the tests in this terminal.");
    await composer.press("Enter");
    await expect(paneChat.getByText("Terminal is here.")).toBeVisible({ timeout: 90_000 });
    expect(model.offers.length).toBeGreaterThan(0);
    for (const offered of model.offers) expect(offered).toContain("terminal_run");
  } finally {
    if (app && page) await teardownSeededElectron({ app, page, userDataDir: userData, tempHome: home, aveHome: featureHome }, { terminate: true });
    rmSync(root, { recursive: true, force: true });
    await new Promise<void>((resolve) => { model.server.closeAllConnections(); model.server.close(() => resolve()); });
  }
});
