import { expect, test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

const VIEWPORT = ".ave-chat-scroll [data-radix-scroll-area-viewport]";
const shell = (command: string, run_in_background = false): ScriptedStep => ({ tool: "bash", args: { command, run_in_background } });
const LONG_ANSWER = Array.from({ length: 60 }, (_, line) => `Answer line ${line + 1}.`).join("\n\n");

interface PlaceRecord { pending?: { top: number; height: number }; box?: { top: number; height: number } }

// Commands run without a card only where the operating system isolates them, and one system is enough to measure a layout.
if (process.platform === "darwin") {
  test("a command's box does not jump, folds with its work and keeps the reading place", async () => {
    test.setTimeout(180_000);
    // The model answers by the number of tool results it was sent, so each turn sets what comes next.
    const steps: ScriptedStep[] = [shell("sh ./wait.sh 3 first"), { text: "The first command is done." }];
    const model = await startScriptedModel(steps);
    let context: SeededElectronContext | undefined;
    try {
      const settings = buildLlmSettings("openai-compatible", model.model);
      settings.appearance = buildE2eBaseSettings(true, "en").appearance;
      (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
      settings.features = { ...(settings.features as Record<string, unknown>), osToolSandbox: true };
      context = await launchSeededElectron({
        sessionTitle: "Command box", historyRows: [{ role: "user", content: "Check the command box." }], settings, seedApiKey: true,
        prepareHome: (aveHome) => {
          const workspace = join(aveHome, "workspace");
          mkdirSync(workspace, { recursive: true });
          writeFileSync(join(workspace, "wait.sh"), 'sleep "$1"; echo "$2"\n');
        },
      });
      const { app, page } = context;
      await setWindowSize(app, 1000, 820, page);
      const mode = await page.evaluate(() => window.ave.permission.setMode("allow"));
      expect(mode.ok).toBe(true);
      // The place of the box before and after its command arrives, read in the same task as the change itself.
      await page.evaluate(() => {
        const record: { pending?: object; box?: object } = {};
        (window as unknown as { commandPlace: object }).commandPlace = record;
        const place = (id: string) => {
          const element = document.querySelector(`[data-testid="${id}"]`);
          const row = document.querySelector('[data-testid="tool-row-header"]');
          if (!element || !row) return undefined;
          const { top, height } = element.getBoundingClientRect();
          return { top: top - row.getBoundingClientRect().top, height };
        };
        new MutationObserver(() => {
          record.pending = place("terminal-observation-pending") ?? record.pending;
          record.box ??= place("terminal-observation-content");
        }).observe(document.body, { childList: true, subtree: true });
      });
      const composer = page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]');
      const say = async (text: string) => { await composer.fill(text); await composer.press("Enter"); };
      const command = (word: string) => page.getByTestId("terminal-observation-command-row").filter({ hasText: word });

      await test.step("the box does not jump when the command arrives", async () => {
        await say("Run the first command.");
        await expect(command("first")).toBeVisible({ timeout: 30_000 });
        const { pending, box } = await page.evaluate(() => (window as unknown as { commandPlace: PlaceRecord }).commandPlace);
        console.log("command place", JSON.stringify({ pending, box }));
        expect(pending).toBeDefined();
        const rounded = (place: PlaceRecord["box"]) => place && { top: Math.round(place.top), height: Math.round(place.height) };
        expect(rounded(box)).toEqual(rounded(pending));
      });

      await test.step("a finished command folds with its work and comes back with it", async () => {
        await expect(page.getByText("The first command is done.")).toBeVisible({ timeout: 30_000 });
        await expect(command("first")).toHaveCount(0);
        const work = page.getByTestId("work-group").last().getByRole("button").first();
        await work.click();
        await expect(command("first")).toBeVisible();
        await expect(page.getByRole("button", { name: "Open in terminal", exact: true })).toBeVisible();
        await work.click();
        await expect(command("first")).toHaveCount(0);
      });

      await test.step("a background command that folds above the reader does not move the text", async () => {
        steps.splice(1, 1, shell("sh ./wait.sh 12 second", true), { text: LONG_ANSWER });
        await say("Run the second command.");
        await expect(page.getByText("Answer line 60.")).toBeAttached({ timeout: 30_000 });
        steps[2] = { text: "The background command is done." };
        await expect(page.getByTestId("terminal-observation-status")).toHaveText("Running in background");
        await expect(page.getByRole("button", { name: "Stop command", exact: true })).toBeVisible();
        const line = page.getByText("Answer line 20.", { exact: true });
        await page.locator(VIEWPORT).hover();
        await expect(async () => {
          await page.mouse.wheel(0, -200);
          await expect(line).toBeInViewport({ timeout: 300 });
        }).toPass({ timeout: 15_000 });
        await page.waitForTimeout(500);
        const top = () => line.evaluate((element) => element.getBoundingClientRect().top);
        const before = await top();
        await expect(command("second")).toBeAttached();
        await expect(command("second")).toHaveCount(0, { timeout: 30_000 });
        await page.waitForTimeout(500);
        const after = await top();
        console.log("reading place", JSON.stringify({ before, after }));
        expect(after).toBeCloseTo(before, 0);
      });
    } finally {
      if (context) await teardownSeededElectron(context, { terminate: true });
      await model.close();
    }
  });
}
