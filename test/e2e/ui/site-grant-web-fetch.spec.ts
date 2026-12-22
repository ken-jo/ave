/**
 * One site grant covers opening and fetching (owner decision 2026-12-11, "fetch 는 두개를 묶도록하자. 그게맞겠다"): after the
 * person allows a site on the agent browser card, a web_fetch to that exact origin in the same conversation shows no card,
 * while a fetch to another origin still asks.
 */
import { expect, test } from "@playwright/test";
import { modelToolCall } from "./browser-execute-call.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";
import { reviewPage, startReviewSite } from "./browser-review-fixture.js";

type Step = { name: string; args: Record<string, unknown> } | { text: string };
const MODEL = "site-grant-fetch-fixture";

/** A model that answers each tool-carrying request with the next step of a fixed plan and records every tool result. */
function plannedModel(plan: readonly Step[], results: string[]) {
  let index = 0;
  const seen = new Set<string>();
  const stream = (response: ServerResponse, delta: object, finish: string) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "plan", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`);
  };
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.url === "/v1/models") { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: MODEL }] })); return; }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: unknown[]; messages?: { role: string; tool_call_id?: string; content: unknown }[] };
    if (!Array.isArray(body.tools) || body.tools.length === 0) { stream(response, { role: "assistant", content: "ok" }, "stop"); return; }
    for (const message of body.messages ?? []) {
      if (message.role !== "tool" || message.tool_call_id === undefined || seen.has(message.tool_call_id)) continue;
      seen.add(message.tool_call_id);
      results.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    }
    const step = plan[index] ?? { text: "PLAN COMPLETE" };
    index += 1;
    const call = "name" in step ? modelToolCall(step.name, step.args) : undefined;
    if (call) stream(response, { role: "assistant", tool_calls: [{ index: 0, id: `call-${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, "tool_calls");
    else if ("text" in step) stream(response, { role: "assistant", content: step.text }, "stop");
  };
}

test("a site allowed on the browser card answers a same-origin web_fetch without a second card", async () => {
  test.setTimeout(180_000);
  const site = await startReviewSite((_request, response, url) => {
    if (url.pathname === "/agent") return reviewPage(response, "<h1>Granted site</h1>", "Granted site");
    return false;
  });
  const other = await startReviewSite(() => false);
  const results: string[] = [];
  const plan: Step[] = [
    { name: "browser_tab_new", args: { url: `${site.base}/agent` } },
    { name: "web_fetch", args: { url: `${site.base}/data.json` } },
    // Control: another port is another exact origin, so it still asks.
    { name: "web_fetch", args: { url: `${other.base}/data.json` } },
  ];
  const answer = plannedModel(plan, results);
  const llm = createServer((request, response) => { void answer(request, response); });
  await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", resolve));
  const address = llm.address();
  if (!address || typeof address === "string") throw new Error("the model fixture has no address");
  const settings = buildLlmSettings("openai-compatible", MODEL) as { llm: { vendors: Record<string, { baseUrl?: string }> }; appearance?: Record<string, unknown> };
  const vendor = settings.llm.vendors["openai-compatible"];
  if (!vendor) throw new Error("the settings fixture has no openai-compatible vendor");
  vendor.baseUrl = `http://127.0.0.1:${address.port}/v1`;
  settings.appearance = { ...settings.appearance, language: "en", mode: "light" };
  const context = await launchSeededElectron({ settings, historyRows: [{ role: "user", content: "Site grant", createdAt: Date.now() }], sessionTitle: "Site grant", launchArgs: ["--disable-gpu"] });
  const { app, page } = context;
  try {
    await setWindowSize(app, 1280, 800, page);
    await page.evaluate(async () => { await (window as unknown as { aveApi: { setApiKey(vendor: string, key: string): Promise<void> } }).aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-site-grant"); });
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    const composer = page.getByTestId("pane-cell:main").getByTestId(TEST_IDS.composerTextarea);
    await composer.fill("Open the fixture site, then fetch its data.");
    await composer.press("Enter");

    // Each card is recorded with the tool it asks for: the site card is allowed, any other card is denied.
    const cards: string[] = [];
    let answered = "";
    await expect.poll(async () => {
      const panel = page.getByTestId("tool-approval-panel").first();
      const id = await panel.getAttribute("data-approval-request-id", { timeout: 250 }).catch(() => null);
      if (id && id !== answered) {
        answered = id;
        const siteAllow = panel.getByRole("button", { name: "Allow this site for this conversation (open and fetch)" });
        if (cards.length === 0 && await siteAllow.isVisible().catch(() => false)) {
          cards.push("site");
          await siteAllow.click();
        } else {
          cards.push(await panel.textContent() ?? "");
          await panel.getByRole("button", { name: /^Deny/ }).first().click();
        }
      }
      return page.getByText("PLAN COMPLETE", { exact: true }).first().isVisible();
    }, { timeout: 150_000 }).toBe(true);

    // One site card, no card for the same-origin fetch, one card for the other origin.
    expect(cards).toHaveLength(2);
    expect(cards[0]).toBe("site");
    expect(cards[1]).toContain(String(other.port));
    expect(results).toHaveLength(3);
    // The same-origin fetch passed permission and reached the fetch itself: its result is the network layer's answer for a
    // loopback address (the fixture site is local), not a permission refusal.
    expect(results[1]).not.toMatch(/denied|not approved|approval/i);
    expect(results[2]).toMatch(/denied|not approved|declined/i);
  } finally {
    await teardownSeededElectron(context);
    llm.close();
    site.server.close();
    other.server.close();
  }
});
