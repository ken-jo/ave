import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { buildE2eBaseSettings, buildLlmSettings, builtMainExists, launchSeededElectron, teardownSeededElectron } from "./seeded-electron.js";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";

/**
 * Rule "Tainted project read": after the turn reads a file, later reads inside the project run without a card, and a read
 * outside it still gets the one-time card. A scripted loopback model drives the real tools and permission decisions.
 */
test("an explain-the-repo turn reads inside the project without cards and asks once outside it", async () => {
  test.setTimeout(300_000);
  expect(builtMainExists()).toBe(true);
  const script: ScriptedStep[] = [];
  const model = await startScriptedModel(script);
  const settings = buildLlmSettings("openai-compatible", model.model);
  settings.appearance = buildE2eBaseSettings(true, "en").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "ave-tainted-read-outside-")));
  writeFileSync(join(outside, "notes.txt"), "outside notes\n");
  let ctx: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    ctx = await launchSeededElectron({ sessionTitle: "Explain the repo", settings, historyRows: [] });
    writePermissionSettingsFixture(ctx.aveHome, JSON.stringify({ permissions: { reviewer: { interactive: { autoApprove: "off" } } } }));
    // The default project, made a git repository.
    const project = realpathSync(join(ctx.aveHome, "workspace"));
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "README.md"), "# Demo\nThe answer lives in src/main.ts.\n");
    writeFileSync(join(project, "src", "main.ts"), "export const answer = 42;\n");
    execFileSync("git", ["init", "-q", project]);
    script.push(
      { tool: "read_file", args: { path: join(project, "README.md") } },
      { tool: "grep_files", args: { pattern: "answer" } },
      { tool: "list_files", args: { path: join(project, "src") } },
      { tool: "read_file", args: { path: join(project, "src", "main.ts") } },
      { tool: "read_file", args: { path: join(outside, "notes.txt") } },
      { text: "The repo exports one answer." },
    );
    const page = ctx.page;
    await page.evaluate(async () => {
      await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-tainted-read");
      const mode = await window.ave.permission.setMode("default");
      if (!mode.ok) throw new Error("Could not select the default mode");
    });
    const composer = page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]');
    await composer.fill("Explain this repo.");
    await composer.press("Enter");

    // The only card of the turn is the outside read, and it is the one-time other-principal card.
    const dock = page.getByTestId(TEST_IDS.approvalDock).first();
    await expect(dock.getByTestId(TEST_IDS.approveButton)).toBeVisible({ timeout: 90_000 });
    await expect(dock.getByTestId("approval-action-primary")).toContainText("notes.txt");
    await expect(dock.getByTestId(TEST_IDS.allowSessionButton)).toBeDisabled();
    await expect(dock.getByText("This request can only be allowed one time; Ave will not remember it.")).toBeVisible();
    const inProject = model.toolResults();
    expect(inProject).toHaveLength(4);
    expect(inProject[1]).toContain("main.ts");
    expect(inProject[3]).toContain("answer = 42");
    await dock.getByTestId(TEST_IDS.approveButton).click();
    await expect(page.getByText("The repo exports one answer.")).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId(TEST_IDS.approveButton)).toHaveCount(0);
    expect(model.toolResults()[4]).toContain("outside notes");
  } finally {
    if (ctx) await teardownSeededElectron(ctx, { terminate: true });
    await model.close();
    rmSync(outside, { recursive: true, force: true });
  }
});
