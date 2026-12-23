import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { ElectronApplication, Page } from "playwright";
import { CHANNELS } from "../../../src/contract/app-contract.js";
import { expect, test } from "./fixtures.js";
import { openInlineSettings } from "./inline-settings.js";
import { applyScheme, buildLlmSettings, launchSeededElectron, quitElectron, setWindowSize } from "./seeded-electron.js";

const PRIVATE = "Cannot open /Users/somebody/letter.md for person@example.test with sk-secret-value at build.internal.example.test";
const HIDDEN = /somebody|letter|sk-secret|example\.test|my salary/u;
const MODEL = "problem-report-model";

/** The outside browser must not open: the main process records the address instead. */
async function recordOutsideAddresses(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { __openedAddresses?: string[] }).__openedAddresses = opened;
    shell.openExternal = async (url: string) => { opened.push(url); };
  });
  return () => app.evaluate(() => (globalThis as { __openedAddresses?: string[] }).__openedAddresses ?? []);
}

/** Pictures of the open window, only when a folder is named. */
async function pictures(app: ElectronApplication, page: Page, name: string): Promise<void> {
  const dir = process.env.AVE_PROBLEM_REPORT_PICTURES;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
    await applyScheme(page, mode, scheme);
    for (const [size, width, height] of [["normal", 1280, 800], ["narrow", 520, 640]] as const) {
      await setWindowSize(app, width, height);
      await page.waitForTimeout(600);
      await page.screenshot({ path: resolve(dir, `${name}-${mode}-${size}.png`) });
    }
  }
  await setWindowSize(app, 1280, 800);
}

async function openReport(page: Page, place = "#root"): Promise<string> {
  await page.locator(place).getByTestId("error-report-button").first().click();
  const text = page.getByTestId("error-report-text");
  await expect(text).toHaveValue(/###/u);
  return text.inputValue();
}

test("reports problems through a public form without sending anything itself", async () => {
  test.setTimeout(180_000);
  const server = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    request.resume();
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: PRIVATE, type: "server_error" } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const settings = buildLlmSettings("openai-compatible", MODEL);
  (settings.llm as { vendors: Record<string, { baseUrl: string }> }).vendors["openai-compatible"].baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  let userDataDir = "";
  let logFile = "";
  const removals: Array<() => Promise<void>> = [];
  let running: ElectronApplication | undefined;
  try {
    const { app, page } = await launchSeededElectron({
      sessionTitle: "Problem report", settings, historyRows: [],
      prepareHome: (aveHome) => {
        // The run before this one: started, never logged its end, and left a crash dump.
        const at = Date.now() - 60_000;
        const row = (more: object) => JSON.stringify({ time: at, pid: 1, hostname: "private-host", module: "ave", ...more });
        mkdirSync(resolve(aveHome, "logs"), { recursive: true });
        logFile = resolve(aveHome, "logs", `ave-${new Date(at).toISOString().slice(0, 10)}.log`);
        writeFileSync(logFile, [
          row({ level: 30, msg: "boot: production log file sink attached" }), row({ level: 50, msg: "child process gone", reason: PRIVATE }), row({ level: 50, msg: PRIVATE }), "",
        ].join("\n"));
        if (!userDataDir) throw new Error("The profile folder is not known yet");
        mkdirSync(resolve(userDataDir, "crash-dumps", "pending"), { recursive: true });
        writeFileSync(resolve(userDataDir, "crash-dumps", "pending", "seeded.dmp"), "seeded");
      },
      owner: {
        seeded: (path, remove) => { userDataDir ||= path; removals.push(remove); },
        starting: () => undefined,
        own: (launched) => { running = launched; },
      },
    });
    const opened = await recordOutsideAddresses(app);
    await setWindowSize(app, 1280, 800);

    await test.step("a crash of the previous run is one inbox entry", async () => {
      await page.getByTestId("notification-bell").click();
      const entry = page.locator('[data-notice-id="previous-crash"]');
      await expect(entry).toBeVisible();
      await entry.getByRole("button").first().click();
      const text = page.getByTestId("error-report-text");
      await expect(text).toHaveValue(/child process gone/u);
      expect(await text.inputValue()).not.toMatch(HIDDEN);
      await pictures(app, page, "crash");
      await page.keyboard.press("Escape");
    });

    await test.step("a provider error", async () => {
      await page.evaluate(() => window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback"));
      const composer = page.getByTestId("composer-textarea").first();
      await composer.fill("please look at my salary letter");
      // Under test the app logs to the console only, so its record of this error is written here.
      appendFileSync(logFile, `${JSON.stringify({ level: 40, time: Date.now(), pid: await app.evaluate(() => process.pid), hostname: "private-host", module: "ave", classification: "unknown", providerError: { statusCode: 400, messagePreview: PRIVATE }, msg: `queryLoop: EARLY-EXIT(stream-error) \u2014 round=0 userMessage="${PRIVATE}"` })}\n`);
      await composer.press("Enter");
      await expect(page.getByTestId("error-report-button")).toBeVisible({ timeout: 60_000 });
      await pictures(app, page, "stream-surface");
      const text = await openReport(page);
      expect(text).toContain("[provider]");
      expect(text).toMatch(/warn ave: queryLoop: EARLY-EXIT\(stream-error\) \(class unknown, status 400\)\n/u);
      expect(text).not.toMatch(HIDDEN);
      await pictures(app, page, "stream");
      expect(await opened()).toEqual([]);
      await page.getByTestId("error-report-open").click();
      await expect.poll(async () => (await opened()).length).toBe(1);
      const url = new URL((await opened())[0] ?? "");
      expect(url.origin + url.pathname).toBe("https://github.com/ken-jo/ave/issues/new");
      expect(url.searchParams.get("report")).toContain("[provider]");
      expect(decodeURIComponent(url.href)).not.toMatch(HIDDEN);
      await page.getByTestId("error-report-text").fill("a".repeat(7_000));
      await expect(page.getByTestId("error-report-too-long")).toBeVisible();
      await pictures(app, page, "too-long");
      await page.keyboard.press("Escape");
    });

    await test.step("an extension failure", async () => {
      await app.evaluate(({ ipcMain }, { channels, message }) => {
        for (const channel of channels) {
          ipcMain.removeHandler(channel);
          ipcMain.handle(channel, () => ({ ok: false, code: "SOURCE_LIST_UNREADABLE", message }));
        }
      }, { channels: [CHANNELS.gitMarketplace.sourcesList, CHANNELS.gitMarketplace.catalogList], message: PRIVATE });
      await openInlineSettings(app, page, "marketplace");
      const text = await openReport(page, '[data-settings-panel="marketplace"]');
      expect(text).toContain("[SOURCE_LIST_UNREADABLE]");
      expect(text).not.toMatch(HIDDEN);
      await pictures(app, page, "extension");
      await page.keyboard.press("Escape");
    });

    await test.step("settings: about and diagnostics", async () => {
      await openInlineSettings(app, page, "about");
      await expect(page.locator('[data-settings-section="about-report"]')).toBeVisible();
      await pictures(app, page, "about");
      // An installed build allows no host unless its deployment names one.
      await app.evaluate(({ ipcMain }, channel) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, () => []);
      }, CHANNELS.telemetry.allowedHosts);
      await openInlineSettings(app, page, "diagnostics");
      await expect(page.getByTestId("telemetry-level").locator("option")).toHaveCount(3);
      await expect(page.getByTestId("telemetry-endpoint")).toHaveCount(0);
      await expect(page.getByTestId("telemetry-crash-endpoint")).toHaveCount(0);
      await page.locator('[data-settings-section="diagnostics-telemetry"]').scrollIntoViewIfNeeded();
      await pictures(app, page, "diagnostics");
    });

    await test.step("a view that cannot be shown", async () => {
      await app.evaluate(({ ipcMain }, [channel, message]) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, () => ({ version: "0.17.0", platform: "darwin", arch: "arm64", userDataPath: { [message]: 1 } }));
      }, [CHANNELS.app.info, PRIVATE] as const);
      await page.reload();
      await page.getByTestId("main-toolbar").first().waitFor();
      expect(await page.evaluate(() => window.aveApi.getErrorReportContext("crash-notice"))).toEqual({ ok: true, context: null });
      await openInlineSettings(app, page, "about").catch(() => undefined);
      await expect(page.locator('[data-settings-section="about-report"]')).toHaveCount(0);
      const text = await openReport(page);
      expect(text).toMatch(/Error: \w*Error: (?:View error 31|An object was used as view content)/u);
      expect(text).toMatch(/Stack:\n {4}renderer\.js:\d+:\d+/u);
      expect(text).not.toMatch(HIDDEN);
      await pictures(app, page, "render");
    });
    expect(await opened()).toHaveLength(1);
  } finally {
    if (running) await quitElectron(running);
    for (const remove of removals.reverse()) await remove();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
