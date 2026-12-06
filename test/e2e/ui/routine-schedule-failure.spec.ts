import { expect, test } from "@playwright/test";
import { localDateKey } from "../../../src/shared/local-date.js";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";
import {
  buildE2eBaseSettings,
  buildLlmSettings,
  launchSeededElectron,
  setWindowSize,
  teardownSeededElectron,
} from "./seeded-electron.js";
import { liveByTestId } from "./live-locator.js";

test("a failed schedule records its reason in the linked chat and the chat can still reply", async () => {
  const chatTitle = "Inventory chat";
  const chatHistory = "Track the inventory here.";
  const routineTitle = "Inventory review";
  const followUp = "Can we continue the inventory review?";
  const reply = "Yes, the inventory review can continue.";
  const modelError = "The requested model was not found.";
  const failure = `Run failed: An error occurred: ${modelError}`;
  const steps: ScriptedStep[] = [
    { error: { status: 404, code: "model_not_found", message: modelError } },
  ];
  const model = await startScriptedModel(steps);
  let context: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    const settings = buildLlmSettings("openai-compatible", model.model);
    settings.appearance = buildE2eBaseSettings(true, "en").appearance;
    const llm = settings.llm as { vendors: Record<string, { baseUrl?: string }> };
    llm.vendors["openai-compatible"].baseUrl = model.baseUrl;
    context = await launchSeededElectron({
      sessionTitle: chatTitle,
      historyRows: [{ role: "user", content: chatHistory }],
      settings,
      seedApiKey: true,
    });
    const { app, page } = context;
    await setWindowSize(app, 1100, 700, page);

    await page.getByTestId("sidebar-routines").click();
    const panel = page.getByTestId("schedule-panel");
    await panel.getByRole("tab", { name: "Day", exact: true }).click();
    await page.getByTestId("pane-action-schedule-add").click();
    await page.getByTestId("pane-action-schedule-add-manual").click();
    const form = liveByTestId(page, "add-routine-modal");
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    await form.getByLabel("Title (optional)", { exact: true }).fill(routineTitle);
    await form.getByLabel("Date", { exact: true }).fill(localDateKey(tomorrow));
    await form.getByLabel("Time", { exact: true }).fill("12:00");
    await form.getByTestId("pre-prompt-input").fill("Review the current inventory.");
    await form.getByTestId("schedule-chat-link").selectOption({ label: chatTitle });
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();

    await panel.getByRole("button", { name: "Next", exact: true }).click();
    const scheduled = panel.getByTestId("schedule-chip").filter({ hasText: routineTitle });
    await expect(scheduled).toHaveAttribute("data-status", "scheduled");
    await scheduled.click();
    const details = page.getByTestId("schedule-item-popover");
    await details.getByRole("button", { name: "Run now", exact: true }).click();
    await page.keyboard.press("Escape");

    await panel.getByRole("button", { name: "Today", exact: true }).click();
    const failed = panel.getByTestId("schedule-chip").filter({ hasText: routineTitle });
    await expect(failed).toHaveAttribute("data-status", "failed");
    await failed.click();
    const recentRuns = details.getByTestId("schedule-recent-runs");
    const failedRun = recentRuns.getByRole("listitem").filter({ hasText: failure });
    await expect(failedRun).toBeVisible();
    await failedRun.getByRole("button", { name: "Open chat", exact: true }).press("Enter");

    const transcript = page.getByTestId("chat-main-column");
    await expect(transcript.getByText(chatHistory, { exact: true })).toBeVisible();
    const record = transcript.getByTestId("schedule-run-record");
    await expect(record).toBeVisible();
    await expect(record).toContainText(`${routineTitle} · ${failure} ·`);
    await expect(record).not.toContainText(/(?:schedulePanel|reasonCodes|be_errorClassifier)\./);

    steps[0] = { text: reply };
    const composer = page.locator('[data-composer-surface="main"]').getByTestId("composer-textarea");
    await composer.fill(followUp);
    await composer.press("Enter");
    await expect(transcript.getByText(followUp, { exact: true })).toBeVisible();
    await expect(transcript.getByText(reply, { exact: true })).toBeVisible();
  } finally {
    try {
      if (context) await teardownSeededElectron(context, { terminate: true });
    } finally {
      await model.close();
    }
  }
});
