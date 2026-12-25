import { test, expect } from "@playwright/test";
import { buildE2eBaseSettings, buildLlmSettings, builtMainExists, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";
import { startScriptedModel } from "./scripted-model.js";

test("a tool that is not in the list is looked up, called and shown as itself, and the list stays", async () => {
  test.setTimeout(180_000);
  expect(builtMainExists()).toBe(true);
  const page = { title: "Sales by month", html: "<table><tr><td>January</td><td>42</td></tr></table>" };
  const model = await startScriptedModel([
    { tool: "tool_search", args: { query: "show a chart" } },
    { tool: "call_tool", args: { name: "render_html", arguments: { title: page.title } } },
    { tool: "call_tool", args: { name: "render_html", arguments: page } },
    { text: "The table is shown." },
  ]);
  const settings = buildLlmSettings("openai-compatible", model.model);
  settings.appearance = buildE2eBaseSettings(true, "en").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  let ctx: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    ctx = await launchSeededElectron({ sessionTitle: "Tools on demand", settings, historyRows: [] });
    await setWindowSize(ctx.app, 1280, 860);
    await ctx.page.evaluate(() => window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-on-demand"));
    const composer = ctx.page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]');
    await composer.fill("Show me the sales.");
    await composer.press("Enter");
    await expect(ctx.page.getByText("The table is shown.")).toBeVisible({ timeout: 90_000 });

    const [definition, misfit, shown] = model.toolResults();
    expect(definition).toContain('<tool-definition name="render_html">');
    expect(misfit).toContain("`html` is required");
    expect(misfit).not.toContain("<tool-definition");
    expect(shown).not.toContain("did not run");
    const lists = model.toolLists();
    expect(lists).toHaveLength(4);
    expect(new Set(lists).size).toBe(1);
    expect(lists[0]).toContain('"call_tool"');
    expect(lists[0]).not.toContain('"render_html"');

    const conversation = ctx.page.getByRole("log", { name: "Conversation" });
    await conversation.getByRole("button", { name: /^Work complete/u }).click();
    const folded = conversation.locator('button[aria-expanded="false"]').filter({ hasText: /^Tools/u });
    while (await folded.count() > 0) await folded.first().click();
    await expect(conversation).not.toContainText("call_tool");
    await ctx.page.screenshot({ path: test.info().outputPath("tools-on-demand.png") });
  } finally {
    if (ctx) await teardownSeededElectron(ctx, { terminate: true });
    await model.close();
  }
});
