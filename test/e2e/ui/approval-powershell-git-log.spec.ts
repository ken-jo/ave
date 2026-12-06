import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { startScriptedModel } from "./scripted-model.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

const COMMIT_SUBJECT = "e2e linked worktree fixture commit";
const MXC_LAUNCHER = resolve("resources", "mxc", process.arch, "wxc-exec.exe");

// The project is a linked worktree whose common git dir sits outside it (rule realhome-linked-gitdir).
function linkedWorktreeProject(aveHome: string): void {
  const main = join(dirname(aveHome), "main-repo");
  mkdirSync(main, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", ...args], { cwd: main, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", COMMIT_SUBJECT);
  git("worktree", "add", "-q", "--detach", join(aveHome, "workspace"), "HEAD");
}

// The container run itself is covered natively by src/tools/__tests__/mxc-linked-worktree-git.integration.test.ts.
if (process.platform === "win32") {
  test("powershell git log in a linked worktree project works", async () => {
    test.skip(!existsSync(MXC_LAUNCHER), `MXC launcher missing: ${MXC_LAUNCHER}`);
    test.setTimeout(300_000);
    const model = await startScriptedModel([{ tool: "powershell", args: { command: "git log -3" } }, { text: "Logged." }]);
    let context: SeededElectronContext | undefined;
    let mainLog = "";
    try {
      const settings = buildLlmSettings("openai-compatible", model.model);
      settings.appearance = buildE2eBaseSettings(true, "en").appearance;
      (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
      context = await launchSeededElectron({
        sessionTitle: "PowerShell git log",
        historyRows: [{ role: "user", content: "Show the git log." }],
        settings,
        seedApiKey: true,
        prepareHome: linkedWorktreeProject,
        onLaunched: (app) => { app.process().stdout?.on("data", (data: Buffer) => { mainLog += data.toString(); }); },
      });
      // Shells move into the container only after boot's start probe passes; before that they take the host route.
      await expect.poll(() => /MXC shell start probe (?:succeeded|failed)/u.test(mainLog), { timeout: 180_000 }).toBe(true);
      expect(mainLog).toContain("MXC shell start probe succeeded");
      // launchBaseEnv drops LOCALAPPDATA from every Windows E2E launch, so the app cannot locate the sandbox state bases and refuses
      // every container write grant before spawn (confinement-state-write-grant).
      test.fixme(true, "E2E launches carry no LOCALAPPDATA; the container route refuses its write grants (confinement-state-write-grant)");
      const { page } = context;
      const composer = page.locator('[data-composer-surface="main"]').getByTestId("composer-textarea");
      await composer.fill("Show the last three commits.");
      await composer.press("Enter");

      const approve = page.getByTestId(TEST_IDS.approvalDock).first().getByTestId(TEST_IDS.approveButton);
      const done = page.getByText("Logged.", { exact: true });
      await expect(approve.or(done)).toBeVisible({ timeout: 60_000 });
      if (await approve.isVisible()) await approve.click();
      await expect(done).toBeVisible({ timeout: 60_000 });
      await page.screenshot({ path: test.info().outputPath("powershell-git-log-linked-worktree.png"), animations: "disabled" });
      expect(model.toolResults()).toHaveLength(1);
      expect(model.toolResults()[0]).toContain(COMMIT_SUBJECT);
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
