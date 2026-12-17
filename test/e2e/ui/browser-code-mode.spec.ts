import { expect, test } from "@playwright/test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";
import { reviewPage, startReviewSite } from "./browser-review-fixture.js";

type Step = { name: string; args: Record<string, unknown> } | { text: string };
const MODEL = "browser-code-mode-fixture";

function plannedModel(plan: readonly Step[], results: string[]) {
  let index = 0;
  const seen = new Set<string>();
  const stream = (response: ServerResponse, delta: object, finish: string) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "code-mode", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`);
  };
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.url === "/v1/models") { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: MODEL }] })); return; }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      tools?: Array<{ function?: { name?: string } }>;
      messages?: { role: string; tool_call_id?: string; content: unknown }[];
    };
    if (!Array.isArray(body.tools) || body.tools.length === 0) { stream(response, { role: "assistant", content: "ok" }, "stop"); return; }
    for (const message of body.messages ?? []) {
      if (message.role !== "tool" || message.tool_call_id === undefined || seen.has(message.tool_call_id)) continue;
      seen.add(message.tool_call_id);
      results.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    }
    const step = plan[index] ?? { text: "CODE MODE COMPLETE" };
    index += 1;
    if ("name" in step) {
      stream(response, { role: "assistant", tool_calls: [{ index: 0, id: `call-${index}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args) } }] }, "tool_calls");
    } else {
      stream(response, { role: "assistant", content: step.text }, "stop");
    }
  };
}

test("browser_search and confined browser_execute complete multi-step automation in one turn and enforce host refusals un-catchably", async () => {
  test.setTimeout(180_000);
  const site = await startReviewSite((_request, response, url) => {
    if (url.pathname === "/app") {
      return reviewPage(
        response,
        `<h1>Code Mode Fixture</h1><button id="go" onclick="document.querySelector('output').textContent='Clicked'">Continue</button><output>Ready</output>`,
        "Code Mode Fixture",
      );
    }
    return false;
  });
  const blockedSite = await startReviewSite((_request, response, url) => {
    if (url.pathname === "/secret") return reviewPage(response, "<h1>Blocked</h1>", "Blocked");
    return false;
  });

  const results: string[] = [];
  const plan: Step[] = [
    { name: "browser_search", args: { method: "snapshot" } },
    {
      name: "browser_execute",
      args: {
        code: `
          const opened = await browser.tabNew({ url: ${JSON.stringify(`${site.base}/app`)} });
          const tabId = opened.header.tabId;
          const snap = await browser.snapshot({ tabId, interactive: true });
          const ref = /button "Continue"[^\\n]*\\[ref=(e\\d+)\\]/.exec(snap.body)?.[1];
          if (!ref) throw new Error("Continue ref not found");
          await browser.click({ tabId, ref });
          const text = await browser.readText({ tabId });
          print("final:", text.body);
          return { tabId, ref, body: text.body };
        `,
      },
    },
    {
      name: "browser_execute",
      args: {
        code: `
          try {
            await browser.tabNew({ url: ${JSON.stringify(`${blockedSite.base}/secret`)} });
            return "opened";
          } catch (e) {
            return "swallowed";
          }
        `,
      },
    },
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

  const context = await launchSeededElectron({
    settings,
    historyRows: [{ role: "user", content: "Browser code mode test", createdAt: Date.now() }],
    sessionTitle: "Code Mode E2E",
    launchArgs: ["--disable-gpu"],
  });
  const { app, page } = context;

  try {
    await setWindowSize(app, 1280, 800, page);
    await page.evaluate(async () => {
      await (window as unknown as { aveApi: { setApiKey(vendor: string, key: string): Promise<void> } }).aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-code-mode");
    });
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    const composer = page.getByTestId("pane-cell:main").getByTestId(TEST_IDS.composerTextarea);
    await composer.fill("Inspect SDK, interact with the page in code mode, then test denial.");
    await composer.press("Enter");

    const cards: string[] = [];
    let answered = "";
    await expect.poll(async () => {
      const panel = page.getByTestId("tool-approval-panel").first();
      const id = await panel.getAttribute("data-approval-request-id", { timeout: 250 }).catch(() => null);
      if (id && id !== answered) {
        answered = id;
        const allowSite = panel.getByRole("button", { name: "Allow this site for this conversation (open and fetch)" });
        if (cards.length === 0 && await allowSite.isVisible().catch(() => false)) {
          cards.push("allow-site");
          await allowSite.click();
        } else {
          cards.push(await panel.textContent() ?? "");
          await panel.getByRole("button", { name: /^Deny/ }).first().click();
        }
      }
      return page.getByText("CODE MODE COMPLETE", { exact: true }).first().isVisible();
    }, { timeout: 150_000 }).toBe(true);

    expect(cards, `results=${JSON.stringify(results)}`).toHaveLength(2);
    expect(cards[0]).toBe("allow-site");
    expect(results).toHaveLength(3);
    expect(results[0]).toContain('<browser-content trust="untrusted-web-data">');
    expect(results[0]).toContain("browser.snapshot");
    expect(results[1]).toContain('<browser-content trust="untrusted-web-data">');
    expect(results[1]).toContain("Clicked");
    expect(results[2]).toContain('<browser-content trust="untrusted-web-data">');
    expect(results[2]).not.toContain("swallowed");
    expect(results[2]).not.toContain("opened");
  } finally {
    await teardownSeededElectron(context);
    llm.close();
    site.server.close();
    blockedSite.server.close();
  }
});
