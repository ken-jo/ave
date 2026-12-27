import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { setAveHomeConfigurationOwner } from "../../../src/shared/ave-home-configuration-access.js";
import { migrateAveHomeConfiguration } from "../../../src/shared/ave-home-configuration.js";
import { ensureAveHomePrivate } from "../../../src/shared/ave-home.js";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { expect, test as base } from "./fixtures.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { setWindowSize } from "./seeded-electron.js";

/** A person's own local server as the memory embedding source: picked, agreed to, used for the map, gone, and left again. */

const NOTES = ["Quarterly report", "Garden plan", "Travel checklist"];
const test = base.extend({
  aveHome: async ({ tempHome }, use) => {
    const aveHome = join(tempHome, ".ave");
    const memories = join(aveHome, "memories");
    mkdirSync(memories, { recursive: true, mode: 0o700 });
    for (const [index, title] of NOTES.entries()) {
      const meta = { v: 1, id: `39c71802-a1a5-4b7b-aee1-841458e40a0${index}`, scope: { type: "global" }, kind: "fact", state: "active", source: "user", createdAt: "2026-01-01T00:00:00.000Z" };
      writeFileSync(join(memories, `note-${index}.md`), [
        "<!-- ave:kind=memory -->",
        `<!-- ave:memory-meta:${Buffer.from(JSON.stringify(meta)).toString("base64url")} -->`,
        `# ${title}\n\nThe text of ${title.toLowerCase()}.\n`,
      ].join("\n"), { mode: 0o600 });
    }
    // Only notes Ave vouches for as its own writes are read; the manifest records these as such.
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
    try { migrateAveHomeConfiguration(aveHome, ensureAveHomePrivate(aveHome)); } finally { setAveHomeConfigurationOwner(undefined); }
    const manifestPath = join(aveHome, "config", ".ave-trust-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: Record<string, { current: string }> };
    for (const index of NOTES.keys()) {
      const name = `memories/note-${index}.md`;
      manifest.entries[name] = { current: createHash("sha256").update(readFileSync(join(aveHome, name))).digest("hex") };
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await use(aveHome);
  },
});
test.use({ seedApiKey: false });

const MODELS = [
  { name: "llama3.3:latest", capabilities: ["completion"] },
  { name: "nomic-embed-text:latest", capabilities: ["embedding"] },
  { name: "far-embed:cloud", capabilities: ["embedding"], remote_host: "https://models.example:443" },
  { name: "my-merge:latest" },
];
let server: Server;
const sent: Array<{ model: string; input: string[] }> = [];
const embeddings = () => sent.flatMap((request) => request.input);
test.beforeEach(async () => {
  sent.length = 0;
  server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const reply = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.url === "/v1/models") return reply(200, { data: MODELS.map(({ name }) => ({ id: name, owned_by: "library" })) });
    if (request.url === "/api/tags") return reply(200, { models: MODELS });
    if (request.url !== "/v1/embeddings") return reply(404, {});
    const { model, input } = JSON.parse(text) as { model: string; input: string | string[] };
    const values = [input].flat();
    sent.push({ model, input: values });
    if (!model.startsWith("nomic")) return reply(400, { error: { message: "this model does not support embeddings" } });
    reply(200, { object: "list", model, usage: { prompt_tokens: 1, total_tokens: 1 }, data: values.map((value, index) => ({ object: "embedding", index, embedding: [1, value.length % 7, index + 1] })) });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
const stopServer = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
test.afterEach(async () => { if (server.listening) await stopServer(); });

for (const { mode, language, width } of [{ mode: "light", language: "ko", width: 1280 }, { mode: "dark", language: "en", width: 620 }] as const) {
  test(`a local embedding model builds the memory map (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page }, testInfo) => {
    const ko = language === "ko";
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await page.evaluate(async ({ mode, language, baseUrl }) => {
      const api = (window as unknown as { aveApi: AveApi }).aveApi;
      await api.updateSettings({ appearance: { mode, language }, llm: { vendors: { ollama: { baseUrl, model: "llama3.3:latest" } } } } as never);
      const listed = await api.listLlmModels({ vendor: "ollama", baseUrl });
      if (!listed.ok) throw new Error(listed.error);
    }, { mode, language, baseUrl });
    const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`local-embedding-${name}-${mode}-${width}.png`) });
    const popup = page.locator('[data-testid="llm-tab:model-popup"]');
    const field = page.getByTestId("memory-embedding-model");
    const section = page.locator('[data-settings-section="memory-embeddings"]');
    const openSettings = async () => {
      await openInlineSettings(app, page, "chat");
      await setWindowSize(app, width, 860);
      const back = page.getByTestId("settings-mobile-back");
      const tab: Locator = page.locator('[role="tab"][id$="trigger-chat"]');
      if (width < 700 && !await back.isVisible()) await tab.click();
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeEnabled();
    };
    const pick = async (id: string) => {
      await expect(popup).toHaveCount(0);
      await field.click();
      await popup.getByTestId("model-picker-tab:api:ollama").click();
      await popup.getByRole("option").filter({ has: page.locator(`[data-model-id="${id}"]`) }).click();
      await expect(popup).toHaveCount(0);
      await expect(field).toContainText(id);
    };
    const saved = () => page.evaluate(async () => { const result = await (window as unknown as { aveApi: AveApi }).aveApi.memoryMap.settingsGet(); return result.ok ? result.value.source : result.error; });
    const map = () => page.evaluate(async () => { const result = await (window as unknown as { aveApi: AveApi }).aveApi.memoryMap.get({ includeUnscoped: true }); return result.ok ? result.value?.status ?? "none" : result.error; });

    await openSettings();
    await pick("far-embed:cloud");
    await expect(section).toContainText("models.example");
    await shot("consent-forwarded");
    await pick("nomic-embed-text:latest");
    const consent = section.getByRole("checkbox").first();
    await expect(consent).toHaveAccessibleName(ko ? /이 기기의 Ollama 서버로/ : /to the Ollama server on this device/);
    await expect(section).not.toContainText(ko ? "이 기기 밖" : "off this device");
    await expect(consent).not.toBeChecked();
    await shot("consent");
    const save = section.getByRole("button", { name: ko ? "저장" : "Save", exact: true });
    await expect(save).toBeDisabled();
    expect(embeddings()).toEqual([]);
    await consent.check();
    await save.click();
    await expect.poll(saved).toBe("provider");

    await closeInlineSettings(app, page);
    await page.getByRole("button", { name: ko ? "메모리" : "Memory", exact: true }).first().click();
    const view = page.getByTestId("memory-view");
    await expect(view).toBeVisible();
    await view.getByRole("button", { name: ko ? "지도 다시 만들기" : "Rebuild map" }).first().click();
    await expect.poll(map, { timeout: 60_000 }).toBe("ready");
    expect(embeddings().map((text) => text.split("\n")[0]).sort()).toEqual([...NOTES].sort());
    await shot("map");

    // A model nobody describes turns out unable: the reason is shown, and the saved choice and the map stay.
    await openSettings();
    await pick("my-merge:latest");
    await section.getByRole("checkbox").first().check();
    await save.click();
    await expect(section.getByRole("alert")).toContainText(ko ? "지도도 그대로" : "your map is unchanged");
    expect(sent.at(-1)).toEqual({ model: "my-merge:latest", input: ["Ave"] });
    expect(await map()).toBe("ready");
    await shot("trial-failed");

    // The server is gone: the same answer, and still nothing lost.
    await stopServer();
    await save.click();
    await expect(section.getByRole("alert")).toBeVisible();
    expect(await saved()).toBe("provider");
    expect(await map()).toBe("ready");

    // Back to the built-in model, with no server to ask.
    await field.click();
    await popup.getByRole("option", { name: ko ? "내장 모델" : "Built-in model" }).click();
    await expect.poll(saved).toBe("local");
    await expect(field).toContainText(ko ? "내장 모델" : "Built-in model");
    await expect(section.getByRole("alert")).toHaveCount(0);
    expect(await map()).toBe("none");
    await shot("built-in");
  });
}
