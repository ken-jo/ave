import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { localDateKey } from "../../../src/shared/local-date.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";
import { liveByTestId } from "./live-locator.js";

// The switch the person leaves on the form decides what a real run may do with the project's files.
for (const { on, linked, later } of [
  { on: true, linked: false }, { on: false, linked: false }, { on: true, linked: true }, { on: false, linked: true },
  { on: true, linked: false, later: true },
]) {
  test(`a schedule with its files switch ${on ? "on" : "off"}${later ? " since a later change" : ""} ${linked ? "in its open chat" : "in a new chat"}`, async () => {
    const chat = "Team notes";
    const title = "Tidy the notes";
    const steps: ScriptedStep[] = [{ text: "placeholder" }, { text: "Done." }];
    const model = await startScriptedModel(steps);
    let context: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
    try {
      const settings = buildLlmSettings("openai-compatible", model.model);
      settings.appearance = buildE2eBaseSettings(true, "en").appearance;
      (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
      let file = "";
      context = await launchSeededElectron({
        sessionTitle: chat, historyRows: [{ role: "user", content: "Keep the notes here." }], settings, seedApiKey: true,
        prepareHome: (aveHome) => {
          mkdirSync(join(aveHome, "workspace"), { recursive: true });
          file = join(realpathSync(join(aveHome, "workspace")), "notes.md");
          steps[0] = { tool: "write_file", args: { path: file, content: "tidy" } };
        },
      });
      const { app, page } = context;
      await setWindowSize(app, 1100, 760, page);
      await page.getByTestId("sidebar-routines").click();
      const panel = page.getByTestId("schedule-panel");
      await panel.getByRole("tab", { name: "Day", exact: true }).click();
      await page.getByTestId("pane-action-schedule-add").click();
      await page.getByTestId("pane-action-schedule-add-manual").click();
      const form = liveByTestId(page, "add-routine-modal");
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      await form.getByLabel("Title (optional)", { exact: true }).fill(title);
      await form.getByLabel("Date", { exact: true }).fill(localDateKey(tomorrow));
      await form.getByLabel("Time", { exact: true }).fill("12:00");
      await form.getByTestId("pre-prompt-input").fill("Tidy the notes.");
      if (linked) await form.getByTestId("schedule-chat-link").selectOption({ label: chat });
      const toggle = form.getByTestId("schedule-files-switch");
      await expect(toggle).toBeChecked();
      if (!on || later) await toggle.click();
      await form.getByRole("button", { name: "Add", exact: true }).click();
      await expect(form).toBeHidden();
      await panel.getByRole("button", { name: "Next", exact: true }).click();
      const chip = panel.getByTestId("schedule-chip").filter({ hasText: title });
      const details = liveByTestId(page, "schedule-item-popover");
      await chip.click();
      // A schedule in the middle of the day leaves the popover little room above and below; it stays in the window and scrolls.
      await expect.poll(async () => {
        const box = await details.boundingBox();
        return box !== null && box.y >= 0 && box.y + box.height <= 760;
      }).toBe(true);
      const savedSwitch = details.getByTestId("schedule-files-switch");
      await expect(savedSwitch).toBeChecked({ checked: on && !later });
      if (later) {
        await savedSwitch.click();
        await details.getByRole("button", { name: "Save", exact: true }).click();
        await expect(details).toBeHidden();
        await chip.click();
        await expect(savedSwitch).toBeChecked();
      }
      await details.getByRole("button", { name: "Run now", exact: true }).click();
      await page.keyboard.press("Escape");

      const card = page.getByTestId(TEST_IDS.approvalDock);
      if (linked && !on) {
        await page.getByText(chat, { exact: true }).first().click();
        await expect(card.first()).toBeVisible({ timeout: 30_000 });
        expect(existsSync(file)).toBe(false);
        return;
      }
      await expect.poll(() => model.toolResults().length, { timeout: 30_000 }).toBeGreaterThan(0);
      await expect(card).toHaveCount(0);
      if (on) expect(readFileSync(file, "utf8")).toBe("tidy");
      else {
        expect(model.toolResults()[0]).toContain("Can change files in this project");
        expect(existsSync(file)).toBe(false);
      }
    } finally {
      try {
        if (context) await teardownSeededElectron(context, { terminate: true });
      } finally {
        await model.close();
      }
    }
  });
}

for (const locale of ["ko", "en"] as const) {
  test(`the labels of the schedule form keep their words whole (${locale})`, async () => {
    const settings = buildLlmSettings();
    settings.appearance = buildE2eBaseSettings(true, locale).appearance;
    const context = await launchSeededElectron({ historyRows: [{ role: "user", content: "Notes" }], settings });
    try {
      const { app, page } = context;
      await setWindowSize(app, 1100, 760, page);
      await page.getByTestId("sidebar-routines").click();
      await page.getByTestId("pane-action-schedule-add").click();
      await page.getByTestId("pane-action-schedule-add-manual").click();
      const form = liveByTestId(page, "add-routine-modal");
      await expect(form.getByTestId("pre-prompt-input")).toBeVisible();
      const broken = await form.evaluate((root) => [...root.querySelectorAll("label > div:first-child")].flatMap((label) => {
        const text = label.firstChild;
        if (!(text instanceof Text)) return [];
        return [...text.data.matchAll(/\S+/g)].filter((word) => {
          const range = document.createRange();
          range.setStart(text, word.index);
          range.setEnd(text, word.index + word[0].length);
          return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1;
        }).map((word) => word[0]);
      }));
      expect(broken).toEqual([]);
    } finally {
      await teardownSeededElectron(context, { terminate: true });
    }
  });
}
