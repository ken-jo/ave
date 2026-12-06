import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { en } from "../../../src/i18n/messages/en.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { startScriptedModel } from "./scripted-model.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

const COMMIT_SUBJECT = "e2e git log fixture commit";

function gitProject(workspace: string): void {
  mkdirSync(workspace, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", ...args], { cwd: workspace, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", COMMIT_SUBJECT);
}

// The Git Bash host route needs the MXC container; this runs the sandbox-off host card, whose saves give the same reason for git.
if (process.platform === "win32") {
  test("bash git log in a git project returns its output after one approval and says why it cannot be saved", async () => {
    test.setTimeout(120_000);
    const model = await startScriptedModel([{ tool: "bash", args: { command: "git log -3" } }, { text: "Logged." }]);
    let context: SeededElectronContext | undefined;
    try {
      const settings = buildLlmSettings("openai-compatible", model.model);
      settings.appearance = buildE2eBaseSettings(true, "en").appearance;
      (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
      settings.features = { ...(settings.features as Record<string, unknown>), osToolSandbox: false };
      context = await launchSeededElectron({
        sessionTitle: "Bash git log",
        historyRows: [{ role: "user", content: "Show the git log." }],
        settings,
        seedApiKey: true,
        prepareHome: (aveHome) => gitProject(join(aveHome, "workspace")),
      });
      const { page } = context;
      const composer = page.locator('[data-composer-surface="main"]').getByTestId("composer-textarea");
      await composer.fill("Show the last three commits.");
      await composer.press("Enter");

      const dock = page.getByTestId(TEST_IDS.approvalDock).first();
      await expect(dock.getByTestId(TEST_IDS.approveButton)).toBeVisible({ timeout: 30_000 });
      // git has no argument grammar Ave can check, so the card says the command needs runtime evaluation, not that the executable is unverified.
      await expect(dock.getByTestId("allow-always-unavailable-reason")).toHaveText(en["toolApprovalDialog.shellExactRuleRuntimeEvaluation"]);
      await dock.getByTestId("approval-allow-menu").click();
      for (const choice of ["allow-project", "allow-everywhere"]) {
        await expect(page.getByTestId(`approval-choice-${choice}`)).toHaveAttribute("data-disabled", "");
        await expect(page.getByTestId(`approval-choice-${choice}-reason`)).toHaveText(en["toolApprovalDialog.shellExactRuleRuntimeEvaluation"]);
      }
      await page.keyboard.press("Escape");
      await page.screenshot({ path: test.info().outputPath("bash-git-log-card.png"), animations: "disabled" });

      await dock.getByTestId(TEST_IDS.approveButton).click();
      await expect(page.getByText("Logged.", { exact: true })).toBeVisible({ timeout: 30_000 });
      expect(model.toolResults()).toHaveLength(1);
      expect(model.toolResults()[0]).toContain(COMMIT_SUBJECT);
      await expect(page.getByTestId(TEST_IDS.approveButton)).toHaveCount(0);
    } catch (error) {
      await test.info().attach("scripted-model-tool-results", { body: JSON.stringify(model.toolResults(), null, 2), contentType: "application/json" });
      throw error;
    } finally {
      try {
        if (context) await teardownSeededElectron(context, { terminate: true });
      } finally { await model.close(); }
    }
  });
}
