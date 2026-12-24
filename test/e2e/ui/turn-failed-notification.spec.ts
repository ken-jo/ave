import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { requiredFixture } from "../../../src/__tests__/support/required-fixture.js";
import { buildLlmSettings, launchSeededElectron, SEEDED_SESSION_ID, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";
import { makeTestT } from "./i18n.js";

const t = makeTestT("ko");
const FAILED = t("be_conversationLoop.notificationTurnFailedTitle");

type Shown = { title: string; body: string };

/** Records system notifications instead of showing them on the desktop of whoever runs this, and says whether an Ave window is in front. */
async function recordNotifications(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ Notification }) => {
    const state = globalThis as unknown as { shown: Electron.Notification[] };
    state.shown = [];
    // Under "test" the notification service delivers nothing.
    process.env.NODE_ENV = "development";
    Notification.prototype.show = function show(this: Electron.Notification) { state.shown.push(this); };
  });
}
const shown = (app: ElectronApplication): Promise<Shown[]> => app.evaluate(() =>
  (globalThis as unknown as { shown: Electron.Notification[] }).shown.map(({ title, body }) => ({ title, body })));
const setFront = (app: ElectronApplication, front: boolean): Promise<void> => app.evaluate(({ BaseWindow }, value) => {
  for (const window of BaseWindow.getAllWindows()) window.isFocused = () => value;
}, front);

async function ask(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer-textarea").fill(text);
  await page.keyboard.press("Enter");
}

test("a failed turn tells a person in another app once, and the master switch silences it", async () => {
  const testInfo = test.info();
  test.setTimeout(180_000);
  let requests = 0;
  let held: ServerResponse | undefined;
  let hold = false;
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "failing", object: "model" }] }));
      return;
    }
    request.resume();
    requests += 1;
    if (hold) { held = response; return; }
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "provider detail", type: "invalid_request_error" } }));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const settings = buildLlmSettings("openai-compatible", "failing") as { llm: { vendors: Record<string, Record<string, unknown>> } };
  Object.assign(requiredFixture(settings.llm.vendors["openai-compatible"]), { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` });
  // The untouched old default of the due-date reminder, and the notice this release owes.
  Object.assign(settings, {
    system: { idleMemoryNoticeSeen: undefined },
    alerts: { osNotificationsEnabled: true, kinds: { "@host:due-soon": { enabled: false, osNotification: false, visibility: "user-visible", seenByUser: false } } },
  });
  const seeded = await launchSeededElectron({
    historyRows: [{ role: "user", content: "안녕" }, { role: "assistant", content: "안녕하세요." }],
    settings: settings as never, seedApiKey: true,
    prepareHome: (home) => {
      const now = new Date().toISOString();
      mkdirSync(join(home, "work-board"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, "work-board", "board.json"), JSON.stringify({ version: 1, nextId: 8, items: [{
        id: 7, title: "주간 보고서 쓰기", status: "planned", priority: "medium", created_at: now, updated_at: now,
        due_at: new Date(Date.now() + 3_600_000).toISOString(),
      }] }), { mode: 0o600 });
    },
  });
  const { app, page } = seeded;
  try {
    await setWindowSize(app, 1280, 860);
    await expect.poll(async () => (await page.evaluate(() => window.aveApi.getSettings())).alerts?.kinds["@host:due-soon"])
      .toMatchObject({ enabled: true, osNotification: true, seenByUser: false });
    await recordNotifications(app);

    await setFront(app, false);
    await ask(page, "비밀 질문");
    await expect.poll(() => shown(app)).toEqual([{ title: FAILED, body: t("be_conversationLoop.notificationTurnFailedBody") }]);
    expect(requests).toBeGreaterThan(0);

    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((value) => window.aveApi.updateSettings({ appearance: { mode: value } }), mode);
      await page.getByTestId("notification-bell").click();
      await expect(page.getByTestId("notification-center")).toContainText(FAILED);
      await expect(page.getByTestId("notification-center")).not.toContainText("notificationCenter.");
      await expect(page.getByTestId("notification-center")).toContainText("업무 보드 마감이 24시간 안으로 다가오면");
      await page.waitForTimeout(500);
      await page.screenshot({ path: testInfo.outputPath(`alerts-${mode}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
    }

    // A click on it opens that conversation.
    await (await app.browserWindow(page)).evaluate((window) => { window.webContents.send("ave:view:activate", { viewKey: "memory" }); });
    await expect(page.getByTestId("memory-view")).toBeVisible();
    await app.evaluate(() => { (globalThis as unknown as { shown: Electron.Notification[] }).shown[0]?.emit("click"); });
    await expect(page.getByTestId("memory-view")).toBeHidden();
    await expect(page.getByTestId("user-message-bubble").last()).toContainText("비밀 질문");
    await expect(page.getByTestId(`sidebar-session-${SEEDED_SESSION_ID}`)).toHaveAttribute("aria-current", "page");

    // In front: the conversation itself shows the failure.
    await setFront(app, true);
    let before = requests;
    await ask(page, "앞에서 실패");
    await expect.poll(() => requests).toBeGreaterThan(before);
    await page.waitForTimeout(1_000);
    expect(await shown(app)).toHaveLength(1);

    // The person stops the turn.
    await setFront(app, false);
    hold = true;
    before = requests;
    await ask(page, "멈출 질문");
    await expect.poll(() => requests).toBeGreaterThan(before);
    await page.keyboard.press("Escape");
    await expect.poll(() => held?.destroyed).toBe(true);
    await page.waitForTimeout(1_000);
    expect(await shown(app)).toHaveLength(1);
    hold = false;

    await page.evaluate(() => window.aveApi.alerts?.setOsNotificationsEnabled(false));
    before = requests;
    await ask(page, "꺼진 상태에서 실패");
    await expect.poll(() => requests).toBeGreaterThan(before);
    await page.waitForTimeout(1_500);
    expect(await shown(app)).toHaveLength(1);
  } finally {
    await teardownSeededElectron(seeded);
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});
