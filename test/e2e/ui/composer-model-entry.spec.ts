import { expect, test } from "@playwright/test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";
import {
  buildE2eBaseSettings,
  buildLlmSettings,
  builtMainExists,
  launchSeededElectron,
  setWindowSize,
  teardownSeededElectron,
} from "./seeded-electron.js";

/** The composer's model entry points, a provider's own error and a read card, driven against a scripted loopback model. */
test("model settings open in place, a rate limit names its reason, and a read card shows the path in one spelling", async () => {
  test.setTimeout(300_000);
  expect(builtMainExists()).toBe(true);
  const upstreamReason = "scripted-model is temporarily rate-limited upstream. Please retry shortly.";
  const steps: ScriptedStep[] = [{ error: { status: 429, code: "429", message: "Provider returned error", metadata: { raw: upstreamReason } } }];
  const model = await startScriptedModel(steps);
  let context: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    // No provider at launch: the composer offers "Set up a provider".
    context = await launchSeededElectron({ sessionTitle: "Model entry", historyRows: [], settings: buildE2eBaseSettings(true, "en"), seedApiKey: false });
    const { app, page } = context;
    await setWindowSize(app, 1280, 860, page);
    await expect(page.getByTestId("main-toolbar").first()).toBeVisible({ timeout: 60_000 });

    // A project of the person's own is selected, not the default one.
    const workspace = realpathSync(mkdtempSync(join(context.aveHome, "..", "model-entry-project-")));
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, ".env"), "FIXTURE_SECRET=not-a-real-secret\n");
    writePermissionSettingsFixture(context.aveHome, JSON.stringify({ permissions: { additionalDirectories: [workspace], reviewer: { interactive: { autoApprove: "off" } } } }));
    await page.evaluate((root) => window.aveApi.updateSettings({ system: { projectSelection: { kind: "root", root } } }), workspace);
    await page.reload();
    const projectButton = page.getByTestId("sidebar-project-button");
    const projectLabel = `Project: ${basename(workspace)}`;
    await expect(projectButton).toHaveAttribute("aria-label", projectLabel, { timeout: 60_000 });

    // From a fresh chat beside a second pane, "Set up a provider" opens Model settings and the project stays selected.
    await page.getByTestId("sidebar-new-chat").click();
    await page.getByTestId("pane-split").first().click();
    await page.getByTestId("pane-split-row").click();
    const setups = page.locator('[data-testid="iab-status-model-setup"]:visible');
    await expect(setups).toHaveCount(2);
    await setups.last().click();
    await expect(projectButton).toHaveAttribute("aria-label", projectLabel);
    await test.info().attach("model-setup-second-pane", { body: await page.screenshot(), contentType: "image/png" });
    await expect(page.locator('[data-settings-section="llm-providers"]')).toBeVisible();
    expect(await page.evaluate(async () => (await window.aveApi.getSettings()).system?.projectSelection)).toEqual({ kind: "root", root: workspace });
    await page.locator('[data-testid="iab-status-model-setup"]:visible').first().click();
    await expect(projectButton).toHaveAttribute("aria-label", projectLabel);
    await test.info().attach("model-setup-two-panes", { body: await page.screenshot(), contentType: "image/png" });
    const composer = page.locator('[data-composer-surface="main"]:visible').first();

    // Connect the scripted provider.
    const llm = buildLlmSettings("openai-compatible", model.model).llm as { vendors: Record<string, { baseUrl?: string }> };
    llm.vendors["openai-compatible"].baseUrl = model.baseUrl;
    await page.evaluate(async (next) => {
      await window.aveApi.updateSettings({ llm: next } as never);
      await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-model-entry");
    }, llm);

    // A rate-limited provider: the chat names the provider's own reason, not "Provider returned error".
    await page.getByTestId("sidebar-new-chat").click();
    await expect(composer.getByTestId("iab-status-model")).toBeVisible({ timeout: 30_000 });
    await composer.getByTestId("composer-textarea").fill("Hello");
    await composer.getByTestId("composer-textarea").press("Enter");
    const transcript = page.getByTestId("chat-main-column");
    await expect(transcript.getByText(upstreamReason, { exact: false })).toBeVisible({ timeout: 180_000 });
    await expect(transcript.getByText("rate limit", { exact: false }).first()).toBeVisible();
    await test.info().attach("rate-limit-reason", { body: await page.screenshot(), contentType: "image/png" });

    // A read card: the host reads the file itself, so the card carries no OS isolation row, and a lower-case drive letter
    // from the model is shown in capitals (Windows) while the args keep it as sent.
    const sentPath = join(workspace.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()), ".env");
    steps[0] = { tool: "read_file", args: { path: sentPath } };
    await composer.getByTestId("composer-textarea").fill("Read the env file");
    await composer.getByTestId("composer-textarea").press("Enter");
    const dock = page.getByTestId(TEST_IDS.approvalDock).first();
    await expect(dock.getByTestId("tool-approval-panel")).toHaveAttribute("data-approval-tool-name", "read_file", { timeout: 60_000 });
    await expect(dock.getByTestId("approval-action-primary")).toContainText(join(workspace, ".env"));
    expect(JSON.parse(await dock.getByTestId("tool-approval-panel").getAttribute("data-approval-args") ?? "{}")).toMatchObject({ path: sentPath });
    await expect(dock.getByTestId("tool-approval-sandbox")).toHaveCount(0);
    await test.info().attach("read-card", { body: await page.screenshot(), contentType: "image/png" });
    await dock.getByTestId(TEST_IDS.denyButton).click();
    await expect(page.getByTestId(TEST_IDS.approvalDock)).toHaveCount(0, { timeout: 30_000 });

    // The model chip's "More models" opens the full model chooser in Model settings, not the Marketplace.
    await composer.getByTestId("iab-status-model").click();
    await page.getByTestId("model-quick-picker-more").click();
    await expect(page.getByTestId("llm-tab:model-search")).toBeVisible();
    await expect(page.getByRole("option", { name: model.model }).first()).toBeVisible();
    await expect(projectButton).toHaveAttribute("aria-label", projectLabel);
    await test.info().attach("model-chooser", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    try {
      if (context) await teardownSeededElectron(context, { terminate: true });
    } finally {
      await model.close();
    }
  }
});
