import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { setAveHomeConfigurationOwner } from "../../../src/shared/ave-home-configuration-access.js";
import { migrateAveHomeConfiguration } from "../../../src/shared/ave-home-configuration.js";
import { ensureAveHomePrivate } from "../../../src/shared/ave-home.js";
import { requiredFixture } from "../../../src/__tests__/support/required-fixture.js";
import { estimateTokens } from "../../../src/shared/token-estimate.js";
import { makeTestT } from "./i18n.js";
import {
  buildIsolatedElectronEnv, buildLlmSettings, launchElectron, launchSeededElectron, MAIN_ENTRY, quitElectron, setWindowSize, settleSurfaceGuides, teardownSeededElectron,
} from "./seeded-electron.js";

const t = makeTestT("ko");
const OLD_PROFILE = "# User Preferences\n## Summary\n- 한국어로 답하기\n## Communication Style\n- 길게 설명하기\n## Workflow Preferences\n## Standing Constraints\n- 금요일 오후에는 배포하지 않기\n";
const NEW_PROFILE = "# User Preferences\n## Summary\n- 한국어로 답하기\n## Communication Style\n- 결론부터 짧게 답하기\n## Workflow Preferences\n- 커밋 전에 테스트를 먼저 돌리기\n## Standing Constraints\n- 금요일 오후에는 배포하지 않기";
const TOPICS = ["보고서 형식", "회의 시간", "코드 스타일", "배포 규칙", "점심 약속", "문서 말투", "테스트 방식", "휴가 계획"];

interface IdleRequest { task: string; inputTokens: number; outputLimit?: number; closedEarly: boolean }

/** A loopback model: idle requests are recorded by the task their system prompt names, and `hold` leaves answers open. */
async function startModel() {
  const idle: IdleRequest[] = [];
  let chatRequests = 0;
  let released = Promise.resolve();
  let release = () => {};
  const answerFor = (task: string) => task.startsWith("Extract only durable user-level") ? NEW_PROFILE
    : task.startsWith("Name existing memories") ? '{"v":1,"retire":[],"expire":[]}'
    : "- 한국어로 짧게, 결론부터 답한다.\n- 금요일 오후에는 배포하지 않는다.";
  const send = (response: ServerResponse, delta: object, finish: string | null) => response.write(`data: ${JSON.stringify({
    id: "idle", object: "chat.completion.chunk", created: 0, model: "idle-model", choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "idle-model", object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages: Array<{ content: unknown }>; tools?: unknown[]; max_tokens?: number; max_completion_tokens?: number;
    };
    const text = body.messages.map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)).join("\n");
    const task = /Current task: ([^\n]+)/.exec(text)?.[1];
    const entry: IdleRequest | undefined = task === undefined ? undefined
      : { task, inputTokens: estimateTokens(text), outputLimit: body.max_tokens ?? body.max_completion_tokens, closedEarly: false };
    if (entry) idle.push(entry);
    else if (body.tools?.length) chatRequests += 1;
    response.on("close", () => { if (entry && !response.writableEnded) entry.closedEarly = true; });
    await released;
    if (response.destroyed) return;
    response.writeHead(200, { "content-type": "text/event-stream" });
    send(response, { role: "assistant", content: task === undefined ? "알겠습니다." : answerFor(task) }, null);
    send(response, {}, "stop");
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    idle,
    chatRequests: () => chatRequests,
    hold: () => { released = new Promise((resolve) => { release = resolve; }); },
    release: () => { release(); },
    close: () => new Promise<void>((resolve) => { release(); server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

function seedHome(aveHome: string): void {
  const memories = join(aveHome, "memories");
  mkdirSync(memories, { recursive: true, mode: 0o700 });
  mkdirSync(join(aveHome, "skills", "weekly-report"), { recursive: true, mode: 0o700 });
  writeFileSync(join(aveHome, "skills", "weekly-report", "SKILL.md"), "---\nname: weekly-report\ndescription: 주간 보고서 쓰기\n---\n요점부터 쓴다.\n", { mode: 0o600 });
  writeFileSync(join(aveHome, "user-preferences.md"), OLD_PROFILE, { mode: 0o600 });
  const names = Array.from({ length: 34 }, (_, index) => {
    const name = `note-${index}.md`;
    const metadata = {
      v: 1, id: `68d0be17-3e57-4ce0-8c85-${String(index).padStart(12, "0")}`, scope: { type: "global" }, kind: index % 2 ? "preference" : "fact",
      state: "active", source: "user", createdAt: "2026-11-03T09:00:00.000Z",
    };
    writeFileSync(join(memories, name), [
      "<!-- ave:kind=memory -->",
      `<!-- ave:memory-meta:${Buffer.from(JSON.stringify(metadata)).toString("base64url")} -->`,
      `# ${TOPICS[index % TOPICS.length]} ${index}\n\n${TOPICS[index % TOPICS.length]}에 대해 기억할 내용 ${index}: 결론을 먼저 쓰고, 근거는 두 줄로 줄이고, 확인한 날짜를 함께 적는다.\n`,
    ].join("\n"), { mode: 0o600 });
    return name;
  });
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  try { migrateAveHomeConfiguration(aveHome, ensureAveHomePrivate(aveHome)); } finally { setAveHomeConfigurationOwner(undefined); }
  // Only files Ave wrote reach a model or are rewritten; the manifest records these as its own.
  const manifestPath = join(aveHome, "config", ".ave-trust-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: Record<string, { current: string }> };
  for (const path of [...names.map((name) => `memories/${name}`), "user-preferences.md"]) {
    manifest.entries[path] = { current: createHash("sha256").update(readFileSync(join(aveHome, path))).digest("hex") };
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

/** The machine running this is never idle, so the two operating system readings the scheduler samples are replaced in the main process. */
async function setAway(app: ElectronApplication, away: boolean): Promise<void> {
  await app.evaluate(({ powerMonitor }, seconds) => {
    const os = process.getBuiltinModule("node:os");
    let idle = 0;
    os.cpus = () => { idle += 1_000; return [{ model: "", speed: 0, times: { user: 0, nice: 0, sys: 0, irq: 0, idle } }]; };
    process.getBuiltinModule("node:module").syncBuiltinESMExports();
    Object.defineProperty(powerMonitor, "onBatteryPower", { configurable: true, value: false });
    powerMonitor.getSystemIdleTime = () => seconds;
  }, away ? 120 : 0);
}

async function openMemoryList(app: ElectronApplication, page: Page) {
  await (await app.browserWindow(page)).evaluate((window) => { window.webContents.send("ave:view:activate", { viewKey: "memory" }); });
  await page.getByTestId("memory-view").getByRole("tab", { name: t("memoryMap.manage"), exact: true }).click();
  const list = page.getByTestId("memory-idle-work");
  await list.locator("summary").click();
  return list;
}

test("tidies memory once while the person is away, stops when they return, and takes a change back", async () => {
  const testInfo = test.info();
  test.setTimeout(240_000);
  const model = await startModel();
  const settings = buildLlmSettings("openai-compatible", "idle-model") as { llm: { vendors: Record<string, Record<string, unknown>> }; features: Record<string, unknown> };
  Object.assign(requiredFixture(settings.llm.vendors["openai-compatible"]), { baseUrl: model.baseUrl });
  Object.assign(settings, { system: { idleMemoryNoticeSeen: undefined } });
  // What every settings file from a version with the old default holds.
  Object.assign(settings.features, { idlePreferenceRefresh: false, idleMemoryConsolidation: false });
  let present = Promise.resolve();
  const seeded = await launchSeededElectron({
    historyRows: [{ role: "user", content: "안녕" }, { role: "assistant", content: "안녕하세요." }],
    settings: settings as never, seedApiKey: true, prepareHome: (home) => { seedHome(home); settleSurfaceGuides(home, "memory-v1"); },
    // From the first moment: whoever runs this may really be away from the machine.
    onLaunched: (launched) => { present = setAway(launched, false); },
  });
  let { app, page } = seeded;
  const notesDir = join(seeded.aveHome, "memories");
  const profile = () => readFileSync(join(seeded.aveHome, "user-preferences.md"), "utf8");
  const digest = () => createHash("sha256").update(readdirSync(notesDir).filter((name) => name.startsWith("note-")).sort()
    .map((name) => readFileSync(join(notesDir, name), "utf8")).join("\0")).update(readFileSync(join(seeded.aveHome, "skills/weekly-report/SKILL.md"))).digest("hex");
  try {
    await present;
    await setWindowSize(app, 1280, 860);
    const before = digest();
    await expect.poll(() => page.evaluate(async () => (await window.aveApi.getSettings()).features)).toMatchObject({ idlePreferenceRefresh: true, idleMemoryConsolidation: true });

    // Nobody has used this window since the notice arrived: only the forgetting pass, which was on before, asks anything.
    await setAway(app, true);
    await expect.poll(() => model.idle.length, { timeout: 60_000 }).toBe(1);
    await page.waitForTimeout(4_000);
    expect(model.idle.map(({ task }) => task.split(" ").slice(0, 2).join(" "))).toEqual(["Name existing"]);
    await setAway(app, false);
    const [forgetting] = model.idle.splice(0);

    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((value) => window.aveApi.updateSettings({ appearance: { mode: value } }), mode);
      await page.getByTestId("notification-bell").click();
      await expect(page.getByTestId("notification-center")).toContainText("이제 자리를 비우면 Ave가 메모리를 정리합니다.");
      await page.screenshot({ path: testInfo.outputPath(`notice-${mode}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
    }

    // A turn is running: idle work waits.
    expect(model.idle).toEqual([]);
    model.hold();
    await page.getByTestId("composer-textarea").fill("오늘 할 일을 알려줘");
    await page.keyboard.press("Enter");
    await expect.poll(model.chatRequests).toBe(1);
    await setAway(app, true);
    await page.waitForTimeout(4_000);
    expect(model.idle).toEqual([]);
    await setAway(app, false);
    model.release();
    await expect(page.getByText("알겠습니다.")).toBeVisible();

    // The person returns while a request is open: it is closed and nothing changes. The scan starts 30 s after the last turn.
    model.hold();
    await setAway(app, true);
    await expect.poll(() => model.idle.length, { timeout: 60_000 }).toBe(1);
    const back = Date.now();
    await setAway(app, false);
    await expect.poll(() => model.idle[0]?.closedEarly, { timeout: 5_000, intervals: [50] }).toBe(true);
    testInfo.annotations.push({ type: "stopped-after-ms", description: String(Date.now() - back) });
    expect(profile()).toBe(OLD_PROFILE);
    model.release();

    await setAway(app, true);
    await expect.poll(profile, { timeout: 30_000 }).toContain("결론부터 짧게 답하기");
    await expect.poll(() => readdirSync(notesDir).filter((name) => name.endsWith(".md") && !name.startsWith("note-") && name !== "MEMORY.md").length).toBe(1);
    // The review of the last turn (again, since it was cut off), the profile and the global summary: one request each.
    const sent = model.idle.length;
    expect(model.idle.map(({ task, closedEarly }) => [task.split(" ").slice(0, 3).join(" "), closedEarly])).toEqual([
      ["Extract only concise", true], ["Extract only concise", false],
      ["Extract only durable", false], ["Create a compact,", false],
    ]);
    expect(digest()).toBe(before);
    testInfo.annotations.push({ type: "idle-requests", description: JSON.stringify(model.idle) });
    writeFileSync(testInfo.outputPath("idle-requests.json"), JSON.stringify([forgetting, ...model.idle], null, 2));

    // Away again, with nothing changed: nothing is sent.
    await setAway(app, false);
    await page.waitForTimeout(2_500);
    await setAway(app, true);
    await page.waitForTimeout(5_000);
    expect(model.idle).toHaveLength(sent);

    const list = await openMemoryList(app, page);
    await expect(list.getByTestId("memory-idle-work-row")).toHaveCount(2);
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((value) => window.aveApi.updateSettings({ appearance: { mode: value } }), mode);
      await page.waitForTimeout(800);
      await page.screenshot({ path: testInfo.outputPath(`list-${mode}.png`), animations: "disabled" });
    }
    await list.getByRole("button", { name: "되돌리기: 내 프로필을 새로 씀" }).click();
    await expect(list.locator('[data-kind="preferences"]')).toContainText("되돌림");
    expect(profile()).toBe(OLD_PROFILE);
    await page.screenshot({ path: testInfo.outputPath("list-undone.png"), animations: "disabled" });

    await page.getByTestId("notification-bell").click();
    await page.getByTestId("notification-center").getByRole("button", { name: "설정에서 바꾸기" }).click();
    await expect(page.getByTestId("idle-preference-refresh-toggle")).toBeVisible();
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((value) => window.aveApi.updateSettings({ appearance: { mode: value } }), mode);
      await page.waitForTimeout(800);
      await page.screenshot({ path: testInfo.outputPath(`settings-${mode}.png`), animations: "disabled" });
    }
    await page.getByTestId("idle-memory-consolidation-toggle").click();
    await expect.poll(() => page.evaluate(async () => (await window.aveApi.getSettings()).features?.idleMemoryConsolidation)).toBe(false);

    // A restart keeps the choice, the notice stays settled, and unchanged memories are still not sent.
    await quitElectron(app);
    app = await launchElectron({
      args: [MAIN_ENTRY, `--user-data-dir=${seeded.userDataDir}`, "--no-sandbox"],
      env: buildIsolatedElectronEnv({ HOME: seeded.tempHome, USERPROFILE: seeded.tempHome, AVE_HOME: seeded.aveHome, AVE_DEV: "1", AVE_E2E: "1", NODE_ENV: "test" }),
    });
    page = await app.firstWindow();
    await page.getByTestId("main-toolbar").first().waitFor({ timeout: 60_000 });
    await setAway(app, true);
    await page.waitForTimeout(8_000);
    expect(model.idle).toHaveLength(sent);
    expect(profile()).toBe(OLD_PROFILE);
    expect(digest()).toBe(before);
    expect((await page.evaluate(async () => (await window.aveApi.getSettings()).features))).toMatchObject({ idlePreferenceRefresh: true, idleMemoryConsolidation: false });
    await page.getByTestId("notification-bell").click();
    await expect(page.getByTestId("notification-center")).not.toContainText("이제 자리를 비우면");
  } finally {
    await teardownSeededElectron({ ...seeded, app, page });
    await model.close();
  }
});
