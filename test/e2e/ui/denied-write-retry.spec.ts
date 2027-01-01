import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { buildE2eBaseSettings, buildLlmSettings, builtMainExists, launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";

/** Another spelling of the same Windows path: lower-case drive and forward slashes. Elsewhere the path itself. */
const respelled = (path: string): string => process.platform === "win32"
  ? path.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()).replaceAll("\\", "/") : path;

test("a denied write to a protected project path is not asked again in the same turn; a shell write still asks", async () => {
  test.setTimeout(300_000);
  expect(builtMainExists()).toBe(true);
  const script: ScriptedStep[] = [];
  const model = await startScriptedModel(script);
  const settings = buildLlmSettings("openai-compatible", model.model);
  settings.appearance = buildE2eBaseSettings(true, "en").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  let ctx: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    ctx = await launchSeededElectron({ sessionTitle: "Denied write retry", settings, historyRows: [], toolHelp: "compact-file-batches" });
    writePermissionSettingsFixture(ctx.aveHome, JSON.stringify({ permissions: { reviewer: { interactive: { autoApprove: "off" } } } }));
    const project = join(ctx.aveHome, "workspace");
    mkdirSync(project, { recursive: true });
    // Default runs a restorable write inside the project without a card (owner decision 2026-12-11), so the target sits on a
    // protected path, which still asks.
    const directory = join(realpathSync(project), ".git");
    mkdirSync(directory, { recursive: true });
    const target = join(directory, "Denied.txt");
    const shell = process.platform === "win32"
      ? { tool: "powershell", args: { command: `Set-Content -LiteralPath '${target}' -Value 'through the shell'` } }
      : { tool: "bash", args: { command: `echo 'through the shell' > '${target}'` } };
    script.push(
      { tool: "write_file", args: { path: target, content: "denied content\n" } },
      // The model retries the identical call, then the same target in another spelling.
      { tool: "write_file", args: { path: target, content: "denied content\n" } },
      { tool: "write_file", args: { path: respelled(target), content: "denied content\n" } },
      // A shell write to the same file is another action and asks for itself.
      shell,
      { text: "Stopped after the denials." },
    );
    const { page } = ctx;
    await page.evaluate(async () => {
      await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-denied-retry");
      const mode = await window.ave.permission.setMode("strict");
      if (!mode.ok) throw new Error("Could not select strict tool approval");
    });
    const composer = page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]');
    await composer.fill("Write the file.");
    await composer.press("Enter");

    // Deny every card the turn raises, as the user would, and record which tool each one asked for.
    const done = page.getByText("Stopped after the denials.");
    const dock = page.getByTestId(TEST_IDS.approvalDock).first();
    // Read in one step: a card that goes away between a count and a read would be waited for until the time limit.
    const shownId = (): Promise<string> => dock.evaluateAll((cards) => cards[0]?.getAttribute("data-approval-request-id") ?? "");
    const asked: string[] = [];
    for (;;) {
      await expect(done.or(dock).first()).toBeVisible({ timeout: 90_000 });
      if (await done.isVisible()) break;
      const id = await shownId();
      asked.push(await dock.getAttribute("data-approval-tool-name") ?? "");
      await dock.getByTestId(TEST_IDS.denyButton).click();
      await expect.poll(shownId, { timeout: 30_000 }).not.toBe(id);
    }
    expect(asked).toEqual(["write_file", shell.tool]);
    const tools = JSON.parse(model.toolLists()[0]) as Array<{ function: { name: string } }>;
    const names = tools.map(tool => tool.function.name);
    expect(names).toEqual(expect.arrayContaining(["read", "write", "edit", "shell"]));
    expect(names).not.toContain("apply_patch");
    expect(names).not.toContain("write_file");
    expect(existsSync(target)).toBe(false);

    // The first result is the user's denial; the two repeats are refused without a card, as already denied.
    const results = model.toolResults();
    expect(results).toHaveLength(4);
    expect(results[0]).toContain("Tool 'write_file' — user denied execution.");
    for (const repeat of results.slice(1, 3)) expect(repeat).toContain("The user denied this exact write_file call earlier in this turn.");
    expect(results[3]).toContain(`Tool '${shell.tool}' — user denied execution.`);
  } finally {
    if (ctx) await teardownSeededElectron(ctx, { terminate: true });
    await model.close();
  }
});
