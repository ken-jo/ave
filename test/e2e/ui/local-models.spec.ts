// Downloading a model through the server on this computer, in the real app. A loopback server plays the model server, and the
// app's own network layer answers for the place the list comes from. Nothing is downloaded.
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { ElectronApplication } from "@playwright/test";
import type { AddressInfo } from "node:net";
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { expect, test } from "./fixtures.js";
import { makeTestT } from "./i18n.js";
import { openInlineSettings } from "./inline-settings.js";
import { setWindowSize } from "./seeded-electron.js";

const GB = 1_000_000_000;
const JUDGE = "example-lab/small-judge-GGUF";
const NAME = `hf.co/${JUDGE}:latest`;
const EMBEDDER = "example-lab/embed-GGUF";
const EMBEDDER_NAME = `hf.co/${EMBEDDER}:latest`;
const MARKED = "hf.co/example-lab/judge-uncensored-GGUF:latest";
const capabilitiesOf = (name: string) => [name === EMBEDDER_NAME ? "embedding" : "decision"];
const OFFERS: Record<string, { id: string; tags: string[]; gated?: string; size: number }[]> = {
  "decision-model": [
    { id: JUDGE, tags: ["license:apache-2.0"], size: 3.4 * GB },
    { id: "example-lab/research-judge-GGUF", tags: ["license:cc-by-nc-4.0"], size: 1.2 * GB },
    { id: "big-lab/large-judge-GGUF", tags: ["license:mit"], size: 900 * GB },
    { id: "closed-lab/judge-GGUF", tags: [], gated: "manual", size: 0 },
    { id: "example-lab/stub-for-tests", tags: ["testing"], size: 1 },
  ],
  "text-generation": [
    { id: "example-lab/chat-27B-GGUF", tags: ["license:apache-2.0"], size: 16 * GB },
    { id: "example-lab/chat-27B-Uncensored-GGUF", tags: ["license:apache-2.0", "uncensored"], size: 16 * GB },
    { id: "big-lab/a-rather-long-name-for-a-chat-model-27B-Instruct-GGUF", tags: ["license:mit", "abliterated"], size: 17 * GB },
  ],
  "sentence-similarity": [{ id: EMBEDDER, tags: ["license:mit"], size: 0.6 * GB }],
};
const ANSWERS: Record<string, unknown> = {};
for (const [tag, models] of Object.entries(OFFERS)) {
  ANSWERS[tag] = models.map(({ id, tags, gated }) => ({ id, tags, gated: gated ?? false, downloads: 1 }));
  for (const { id, size } of models) ANSWERS[`/v2/${id}/manifests/latest`] = { layers: [{ size }], config: { size: 400 } };
}

let server: Server;
let origin = "";
let installed: string[] = [];
let pull: ServerResponse | null = null;
let pullsClosed = 0;
/** The headers of every request to the place the list comes from. */
let asked: IncomingHttpHeaders[] = [];
const report = (value: object) => pull?.write(`${JSON.stringify(value)}\n`);

test.beforeAll(async () => {
  server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const json = (body: unknown) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    const url = new URL(request.url ?? "", "http://hub.test");
    const path = url.pathname;
    if (path.startsWith("/hub/")) {
      asked.push(request.headers);
      json(ANSWERS[url.searchParams.get("filter") ?? ""] ?? ANSWERS[url.searchParams.get("pipeline_tag") ?? ""] ?? ANSWERS[path.slice("/hub".length)] ?? []);
      return;
    }
    if (path === "/api/pull") {
      pull = response;
      response.on("close", () => { pullsClosed += 1; });
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      report({ status: "pulling manifest" });
    } else if (path === "/api/tags") json({ models: installed.map((name) => ({ name, capabilities: capabilitiesOf(name) })) });
    else if (path === "/api/show") json({ capabilities: capabilitiesOf((JSON.parse(text) as { model: string }).model) });
    else if (path === "/api/delete") {
      installed = installed.filter((name) => name !== (JSON.parse(text) as { model: string }).model);
      response.end();
    } else if (path === "/v1/models") json({ data: installed.map((id) => ({ id })) });
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
test.beforeEach(() => { installed = []; pull = null; pullsClosed = 0; asked = []; });

/** This server answers for the place the list comes from. */
const standIn = (app: ElectronApplication) => app.evaluate(({ net }, origin) => {
  const { promises } = process.getBuiltinModule("node:dns");
  const lookup = promises.lookup;
  promises.lookup = (async (host: string, ...rest: unknown[]) => host === "huggingface.co" ? [{ address: "93.184.216.34", family: 4 }]
    : await (lookup as (...args: unknown[]) => Promise<unknown>)(host, ...rest)) as typeof lookup;
  const request = net.request.bind(net);
  net.request = (options) => request(typeof options === "string" ? options
    : { ...options, url: options.url?.replace("https://huggingface.co", `${origin}/hub`) });
}, origin);

test.use({ seedApiKey: false });

for (const { mode, language, width } of [
  { mode: "light", language: "ko", width: 1280 },
  { mode: "dark", language: "en", width: 760 },
] as const) {
  test(`a judge is downloaded, picked and deleted (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page }, testInfo) => {
    const t = makeTestT(language);
    await standIn(app);
    const saveAddress = (baseUrl: string) => page.evaluate(async ({ baseUrl, mode, language }) => {
      const saved = await (window as unknown as { aveApi: AveApi }).aveApi.updateSettings({ appearance: { mode, language }, llm: { vendors: { ollama: { baseUrl } } } } as never);
      if ("ok" in saved && saved.ok === false) throw new Error(saved.error);
    }, { baseUrl, mode, language });
    const shot = async (name: string) => {
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => (document.body.textContent ?? "").match(/\blocalModels\.\w+/gu))).toBeNull();
      await page.screenshot({ path: testInfo.outputPath(`${name}-${mode}-${language}.png`) });
    };

    // Nothing answers there.
    await saveAddress("http://127.0.0.1:9/v1");
    await openInlineSettings(app, page, "agent-setup");
    await setWindowSize(app, width, 900);
    // The narrow page starts with the list of pages.
    if (width < 800) await page.locator('[role="tab"][id$="trigger-agent-setup"]').click();
    const section = page.locator('[data-settings-section="local-models"]');
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByRole("button", { name: t("localModels.installGuide") })).toBeVisible();
    await shot("1-not-running");
    await saveAddress(`${origin}/v1`);
    await section.getByRole("button", { name: t("localModels.checkAgain") }).click();
    await expect(section.getByRole("button", { name: t("localModels.installGuide") })).toHaveCount(0);

    // The list of judges, from the row that picks one.
    await page.getByTestId("agent-setup-judge").click();
    const picker = page.getByTestId("model-picker-list");
    await picker.getByTestId("model-picker-tab:api:ollama").click();
    await expect(picker.getByTestId("offered-models-load")).toBeVisible();
    expect(asked).toEqual([]);
    await picker.getByTestId("offered-models-load").click();
    await expect(picker.locator("[data-offered-model]")).toHaveCount(4);
    await shot("2-list");
    await picker.getByRole("button", { name: t("localModels.lookAt", { model: JUDGE }) }).click();
    const panel = picker.getByTestId("local-model-panel");
    await expect(panel).toContainText(`huggingface.co/${JUDGE}`);
    await shot("3-facts");

    // Stopped, then taken up again.
    await panel.getByTestId("local-model-download").click();
    await expect.poll(() => pull).not.toBeNull();
    report({ status: "pulling a", digest: "sha256:a", total: 3.4 * GB, completed: 1.5 * GB });
    await expect(panel.getByRole("progressbar")).toHaveAttribute("value", String(1.5 * GB));
    await expect(panel.getByRole("progressbar")).toBeInViewport();
    await shot("4-progress");
    await panel.getByRole("button", { name: t("localModels.cancel") }).click();
    await expect(panel).toContainText(t("localModels.cancelled"));
    await expect.poll(() => pullsClosed).toBe(1);
    pull = null;
    await panel.getByTestId("local-model-download").click();
    await expect.poll(() => pull).not.toBeNull();
    installed = [NAME];
    report({ status: "pulling a", digest: "sha256:a", total: 3.4 * GB, completed: 3.4 * GB });
    report({ status: "success" });
    (pull as ServerResponse | null)?.end();

    // It is picked by itself, and goes through the same questions as any other judge.
    await expect(page.getByTestId("agent-setup-consent")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("agent-setup-judge")).toContainText(NAME);
    await shot("5-picked");
    const row = section.locator(`[data-local-model="${NAME}"]`);
    // The page knows of a download that ran in the list.
    await expect(row).toBeVisible();
    await section.getByTestId("local-models-open").click();
    await expect(section.locator("[data-offered-model]")).toHaveCount(1);
    await section.scrollIntoViewIfNeeded();
    await shot("6-settings");
    await row.getByRole("button", { name: t("localModels.removeModel", { model: NAME }) }).click();
    await shot("7-delete");
    await row.getByRole("button", { name: t("localModels.removeNow") }).click();
    await expect(section).toContainText(t("localModels.none"));

    // The only model the server had: it is no longer offered.
    await page.getByTestId("agent-setup-consent").getByRole("button", { name: t("agentSetup.cancel") }).click();
    await page.getByTestId("agent-setup-judge").click();
    await picker.getByTestId("model-picker-tab:api:ollama").click();
    await expect(picker.getByTestId("offered-models")).toBeVisible();
    await expect(picker.getByRole("option", { name: new RegExp(NAME) })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // The memory row keeps a list of its own, and picks its download too.
    pull = null;
    await page.getByTestId("memory-embedding-model").click();
    await picker.getByTestId("model-picker-tab:api:ollama").click();
    await picker.getByTestId("offered-models-load").click();
    await picker.getByRole("button", { name: t("localModels.lookAt", { model: EMBEDDER }) }).click();
    await panel.getByTestId("local-model-download").click();
    await expect.poll(() => pull).not.toBeNull();
    installed = [EMBEDDER_NAME];
    report({ status: "success" });
    (pull as ServerResponse | null)?.end();
    await expect(page.getByTestId("memory-embedding-model")).toContainText(EMBEDDER_NAME, { timeout: 15_000 });
    installed = [];
    expect(installed).toEqual([]);
    expect(asked.flatMap((headers) => Object.keys(headers)).filter((name) => ["cookie", "authorization", "referer"].includes(name))).toEqual([]);
    expect(new Set(asked.map((headers) => `${headers["user-agent"]} ${headers["accept-language"]}`))).toEqual(new Set(["Ave en"]));
  });
}

for (const { mode, language, width } of [
  { mode: "light", language: "ko", width: 1280 },
  { mode: "dark", language: "en", width: 1280 },
  { mode: "light", language: "en", width: 620 },
  { mode: "dark", language: "ko", width: 620 },
] as const) {
  test(`a model without its safeguards is marked and stays in its place (${mode}, ${language}, ${width})`, async ({ app, mainWindow: page }, testInfo) => {
    const t = makeTestT(language);
    installed = [MARKED];
    await standIn(app);
    await page.evaluate(async ({ baseUrl, mode, language }) => {
      const api = (window as unknown as { aveApi: AveApi }).aveApi;
      await api.updateSettings({ appearance: { mode, language }, llm: { vendors: { ollama: { baseUrl } } } } as Parameters<AveApi["updateSettings"]>[0]);
      await api.listLlmModels({ vendor: "ollama", baseUrl });
    }, { baseUrl: `${origin}/v1`, mode, language });
    await openInlineSettings(app, page, "agent-setup");
    await setWindowSize(app, width, 900);
    if (width < 800) await page.locator('[role="tab"][id$="trigger-agent-setup"]').click();
    const section = page.locator('[data-settings-section="local-models"]');
    await section.scrollIntoViewIfNeeded();
    await section.getByTestId("local-models-open").click();
    await section.getByText(t("modelPicker.kindChat"), { exact: true }).first().click();
    const offered = section.locator("[data-offered-model]");
    await expect(offered).toHaveCount(OFFERS["text-generation"]?.length ?? 0);
    // As they were sent, by downloads: the mark moves nothing and leaves nothing out.
    expect(await offered.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-offered-model")))).toEqual(OFFERS["text-generation"]?.map(({ id }) => id));
    await expect(offered.first().getByTestId("safeguards-removed")).toHaveCount(0);
    await expect(section.getByTestId("safeguards-removed")).toHaveCount(2);
    await section.getByTestId("safeguards-removed").last().scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath(`8-marked-${mode}-${language}-${width}.png`) });

    await page.getByTestId("agent-setup-judge").click();
    const picker = page.getByTestId("model-picker-list");
    await picker.getByTestId("model-picker-tab:api:ollama").click();
    const row = picker.locator("[data-model-row]").filter({ hasText: MARKED });
    await expect(row.getByTestId("safeguards-removed")).toBeVisible();
    await expect(row.getByTestId("safeguards-removed")).toHaveAttribute("title", t("localModels.unguardedDetail"));
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath(`9-marked-picker-${mode}-${language}-${width}.png`) });
  });
}
