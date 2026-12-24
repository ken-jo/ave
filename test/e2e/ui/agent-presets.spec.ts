// Presets, export and import in the real app: a preset that lacks its model, one that is applied and undone, the setup written to a
// file and a changed file read back. A loopback server plays every model.
import { expect, test } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { makeTestT } from "./i18n.js";
import { openInlineSettings } from "./inline-settings.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";

const HARD = "heavy-model";
const LIGHT = "light-model";
const JUDGE = "tiny-judge";
const KEY = "sk-e2e-not-a-real-key";

for (const { mode, language, width } of [{ mode: "light", language: "ko", width: 1280 }, { mode: "dark", language: "en", width: 760 }] as const) {
  test(`a setup is chosen, undone, saved and read back (${mode}, ${language}, ${width})`, async () => {
    const testInfo = test.info();
    test.setTimeout(240_000);
    const t = makeTestT(language);
    const folder = mkdtempSync(join(tmpdir(), "ave-agent-presets-"));
    const file = join(folder, "setup.json");
    const server = createServer((request, response) => {
      const json = (body: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
      if (request.url === "/v1/models") {
        json({ data: [HARD, LIGHT, JUDGE].map((id) => ({ id, supported_output_modalities: [id === JUDGE ? "decision" : "text"] })) });
        return;
      }
      let text = "";
      request.on("data", (chunk) => { text += String(chunk); });
      request.on("end", () => {
        const { questions = {} } = JSON.parse(text) as { questions?: Record<string, unknown> };
        json({ model: JUDGE, answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.1 }])) });
      });
    });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const settings = buildLlmSettings("openai-compatible", HARD) as { llm: { vendors: Record<string, { baseUrl?: string }> }; appearance?: Record<string, unknown> };
    settings.llm.vendors["openai-compatible"] = { ...settings.llm.vendors["openai-compatible"], baseUrl: origin };
    settings.appearance = { ...settings.appearance, language, mode };
    const context = await launchSeededElectron({ settings, historyRows: [{ role: "user", content: "Setup", createdAt: Date.now() }], sessionTitle: "Setup" });
    const { app, page } = context;
    const shot = async (name: string) => {
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => (document.body.textContent ?? "").match(/\b(?:agentSetup|agentPresets|safetyFilter)\.\w+/gu))).toBeNull();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${mode}-${language}-${width}.png`) });
    };
    const held = () => page.evaluate(async () => {
      const api = (window as unknown as { aveApi: AveApi }).aveApi;
      const [orchestrator, filter, all] = await Promise.all([api.orchestrator(), api.safetyFilter(), api.getSettings()]);
      return {
        mode: orchestrator.settings.mode, raise: orchestrator.settings.raise, judge: orchestrator.settings.judge?.model, filterOn: filter.settings.on, web: filter.settings.web,
        compaction: all.llm.compactionModelSelection?.model ?? null, memoryManager: all.llm.memoryManagerModelSelection?.model ?? null, idle: all.features?.idlePreferenceRefresh,
      };
    });
    const choose = async (model: string) => {
      await page.getByTestId("model-picker-list").last().getByRole("option").filter({ hasText: model }).first().click();
    };
    try {
      await setWindowSize(app, width, 900, page);
      await page.evaluate(async ({ baseUrl, key }) => {
        const api = (window as unknown as { aveApi: AveApi }).aveApi;
        await api.setApiKey("openai-compatible", key);
        await api.listLlmModels({ vendor: "openai-compatible", baseUrl });
      }, { baseUrl: origin, key: KEY });
      await app.evaluate(({ dialog }, path) => {
        Object.assign(dialog, {
          showOpenDialog: async () => ({ canceled: false, filePaths: [path] }),
          showSaveDialog: async () => ({ canceled: false, filePath: path }),
        });
      }, file);

      await openInlineSettings(app, page, "agent-setup");
      await setWindowSize(app, width, 900, page);
      if (width < 800) await page.locator('[role="tab"][id$="trigger-agent-setup"]').click();
      const presets = page.locator('[data-settings-section="agent-presets"]');
      const pressed = (id: string) => expect(presets.getByTestId(`agent-preset-${id}`)).toHaveAttribute("aria-pressed", "true");
      const row = (id: string) => page.getByTestId(`agent-setup-row:${id}`);
      await pressed("base");
      await shot("1-page");

      // Nothing is tested yet: the preset says what to choose first and leads there.
      await presets.getByTestId("agent-preset-save").click();
      await expect(page.getByTestId("agent-setup-apply")).toBeDisabled();
      await shot("2-needed");
      await row("orchestrator.judge").getByRole("button").click();
      const orchestrator = page.locator('[data-settings-section="agent-orchestrator"]');
      await expect(orchestrator).toBeInViewport();
      await orchestrator.getByTestId("agent-setup-by-task").click();
      await choose(JUDGE);
      await orchestrator.getByRole("radio", { name: t("agentSetup.runsHere") }).click();
      await orchestrator.getByTestId("agent-setup-confirm").click();
      await expect(orchestrator.getByTestId("agent-setup-confirm")).toHaveCount(0);
      await orchestrator.getByTestId("agent-setup-easy").click();
      await choose(LIGHT);
      await pressed("save");
      const filter = page.locator('[data-settings-section="agent-safety-filter"]');
      await filter.getByTestId("safety-filter-on").click();
      await choose(JUDGE);
      // It is known to run on this computer, so there is nothing more to agree to.
      await expect(filter.getByTestId("safety-filter-on")).toBeChecked();
      await expect(presets.getByTestId("agent-preset-custom")).toBeVisible();

      await presets.getByTestId("agent-setup-export").click();
      await expect(presets.getByRole("status")).toHaveText(t("agentPresets.exported"));
      const text = readFileSync(file, "utf8");
      for (const secret of [KEY, "127.0.0.1", "consentedAt", "credentialScope", folder]) expect(text).not.toContain(secret);
      const written = JSON.parse(text) as Record<"orchestrator" | "safetyFilter" | "jobs" | "idle", Record<string, unknown>>;
      expect(written.orchestrator).toEqual({ mode: "by-task", raise: true, easy: { provider: "openai-compatible", model: LIGHT }, judge: { provider: "openai-compatible", model: JUDGE } });
      await presets.scrollIntoViewIfNeeded();
      await shot("3-exported");

      const chosen = await held();
      await presets.getByTestId("agent-preset-base").click();
      await expect(row("safetyFilter.on")).toContainText(t("agentPresets.weaker"));
      await shot("4-review");
      await page.getByTestId("agent-setup-apply").click();
      await pressed("base");
      expect(await held()).toMatchObject({ mode: "same", filterOn: false });
      await shot("5-applied");
      await presets.getByTestId("agent-setup-undo").click();
      await expect(presets.getByTestId("agent-preset-custom")).toBeVisible();
      expect(await held()).toEqual(chosen);

      await presets.getByTestId("agent-preset-base").click();
      await page.getByTestId("agent-setup-apply").click();
      await pressed("base");
      const before = await held();
      writeFileSync(file, JSON.stringify({
        ...written, permissions: { mode: "allow" },
        orchestrator: { ...written.orchestrator, raise: false }, safetyFilter: { ...written.safetyFilter, web: false },
        jobs: { compaction: { provider: "openai-compatible", model: LIGHT }, memoryManager: { provider: "openai-compatible", model: "nowhere" } },
        idle: { preferenceRefresh: !before.idle },
      }));
      await presets.getByTestId("agent-setup-import").click();
      await expect(row("orchestrator.mode")).toHaveAttribute("data-state", "by-hand");
      await expect(row("safetyFilter.on")).toHaveAttribute("data-state", "by-hand");
      await expect(row("llm.memoryManagerModelSelection")).toHaveAttribute("data-state", "missing");
      await expect(row("llm.compactionModelSelection")).toHaveAttribute("data-state", "change");
      expect(await held()).toEqual(before);
      await shot("6-import");
      await page.keyboard.press("Escape");
      await expect(presets.getByTestId("agent-setup-import")).toBeFocused();
      await presets.getByTestId("agent-setup-import").click();
      await page.getByTestId("agent-setup-apply").click();
      await expect(presets.getByRole("status")).toHaveText(t("agentPresets.applied"));
      expect(await held()).toEqual({ ...before, raise: false, web: false, compaction: LIGHT, idle: !before.idle });
      // The row shows the written model as one it offers itself.
      await expect(page.locator('[data-settings-section="llm-compaction"]')).toContainText(LIGHT);
      await expect(page.locator('[data-settings-section="llm-compaction"]').getByRole("alert")).toHaveCount(0);
      await expect(page.getByTestId("idle-preference-refresh-toggle")).toBeChecked({ checked: !before.idle });
      await presets.getByTestId("agent-setup-undo").click();
      await expect(presets.getByRole("status")).toHaveText(t("agentPresets.undone"));
      expect(await held()).toEqual(before);

      writeFileSync(file, "not a setup");
      await presets.getByTestId("agent-setup-import").click();
      await expect(presets.getByRole("alert")).toHaveText(t("agentPresets.fileInvalid"));
      expect(await held()).toEqual(before);
    } finally {
      await teardownSeededElectron(context);
      server.closeAllConnections();
      server.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
