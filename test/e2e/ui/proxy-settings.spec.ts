import { expect, test } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import type { ElectronApplication } from "playwright";
import { PROXY_USER, passwordProxy, recordingTarget } from "../../../src/__tests__/support/password-proxy.js";
import { openUserBrowserTab, typeAddress } from "./browser-review-fixture.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { MAIN_ENTRY, buildE2eBaseSettings, buildIsolatedElectronEnv, buildLlmSettings, launchElectron, launchSeededElectron, quitElectron, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

/** Every file below `root` that contains `text`. */
function filesWith(root: string, text: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).map((name) => join(root, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path).includes(text));
}

function loadPage(app: ElectronApplication, url: string): Promise<string> {
  return app.evaluate(async ({ BrowserWindow }, address) => {
    const window = new BrowserWindow({ show: false, webPreferences: { partition: `proxy-fixture-${new URL(address).pathname}` } });
    try {
      await window.loadURL(address);
      return await window.webContents.executeJavaScript("document.body.innerText") as string;
    } finally { window.destroy(); }
  }, url);
}

test("the proxy page sends models and pages through a proxy with a password, and nothing directly", async () => {
  test.setTimeout(120_000);
  const target = await recordingTarget();
  const proxy = await passwordProxy(target.port);
  let context: SeededElectronContext | undefined;
  try {
    const settings = buildLlmSettings("openai", "gpt-4.1");
    settings.appearance = buildE2eBaseSettings(true, "en").appearance;
    // What an earlier version stored for "Off", which covered sandboxed commands only.
    settings.upstreamProxy = { mode: "off", manualUrl: "", bypass: "", resolvesNames: false };
    context = await launchSeededElectron({
      settings, seedApiKey: true, sessionTitle: "Proxy", historyRows: [{ role: "user", content: "Hello" }],
      // A direct attempt from Chromium reaches the recording target; every other name leads nowhere.
      launchArgs: ["--use-mock-keychain", "--no-proxy-server", `--host-resolver-rules=MAP *.x.test 127.0.0.1:${target.port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`],
    });
    const { app, page } = context;
    // The recording works: without a proxy the same page arrives directly.
    expect(await loadPage(app, "http://page.x.test/before")).toBe("target");
    expect(target.direct).toEqual(["GET /before"]);

    await page.getByTestId("notification-bell").first().click();
    await expect(page.getByTestId("notification-history")).toContainText("\"Off\" is gone and became \"Use system settings\".");
    await page.keyboard.press("Escape");

    await openInlineSettings(app, page, "proxy");
    await expect(page.getByTestId("proxy-widened")).toBeVisible();
    await expect(page.getByTestId("proxy-mode-system")).toBeChecked();
    await page.getByTestId("proxy-mode-manual").click();
    await page.getByTestId("proxy-address").fill("http://127.0.0.1");
    await page.getByTestId("proxy-port").fill(String(proxy.port));
    await page.getByTestId("proxy-username").fill(PROXY_USER.username);

    // A wrong password goes out once and is not stored.
    await page.getByTestId("proxy-password").fill("not-the-password");
    await page.getByTestId("proxy-save").click();
    await expect(page.getByTestId("proxy-error")).toHaveText("The proxy did not accept the user name or password. Nothing was saved.");
    expect(proxy.asked.map(({ carried }) => carried)).toEqual(["wrong"]);

    await page.getByTestId("proxy-password").fill(PROXY_USER.password);
    await page.getByTestId("proxy-save").click();
    await expect(page.getByTestId("proxy-message")).toHaveText("Saved. New connections use it now.");
    await expect(page.getByTestId("proxy-password")).toHaveValue("");
    await expect(page.getByTestId("proxy-password")).toHaveAttribute("placeholder", "Saved");

    // A session nobody used before, loaded at once.
    expect(await loadPage(app, "http://page.x.test/after")).toBe("target");

    await closeInlineSettings(app, page);
    const composer = page.locator('[data-composer-surface="main"]').getByTestId("composer-textarea");
    const tunnels = () => proxy.asked.filter(({ url, carried }) => url === "api.openai.com:443" && carried !== "wrong");
    const before = tunnels().length;
    await composer.fill("Hello there");
    await composer.press("Enter");
    // The model call asks the proxy for a tunnel. It ends at the local target, which speaks no TLS, so the call goes no further.
    await expect.poll(() => tunnels().length, { timeout: 30_000 }).toBeGreaterThan(before);
    expect(new Set(tunnels().map(({ carried }) => carried))).toEqual(new Set(["right"]));

    // A program Ave starts: marketplace git asks through Ave's door, which signs in for it.
    const settingsPage = await openInlineSettings(app, page, "marketplace");
    await settingsPage.getByTestId("git-marketplace:add-menu").click();
    await settingsPage.getByRole("menuitem", { name: "Add marketplace" }).click();
    await settingsPage.getByTestId("git-marketplace:add:url").fill("https://git.x.test/acme/tools");
    await settingsPage.getByTestId("git-marketplace:add:check").click();
    await expect.poll(() => proxy.asked.filter(({ url }) => url === "git.x.test:443").map(({ carried }) => carried)[0], { timeout: 30_000 }).toBe("right");
    await expect(settingsPage.getByTestId("git-marketplace:add:error")).toBeVisible({ timeout: 30_000 });

    expect(target.proxied).toContain("GET /after");
    expect(target.direct).toEqual(["GET /before"]);
    expect(proxy.asked.filter(({ carried }) => carried === "wrong")).toHaveLength(1);
    // The setting is stored; the password is in no log, settings file or page.
    expect(filesWith(context.userDataDir, `127.0.0.1:${proxy.port}`).length).toBeGreaterThan(0);
    for (const root of [context.userDataDir, context.aveHome]) expect(filesWith(root, PROXY_USER.password)).toEqual([]);
    expect(await page.content()).not.toContain(PROXY_USER.password);
  } finally {
    if (context) await teardownSeededElectron(context, { terminate: true });
    await proxy.close();
    await target.close();
  }
});

test("a start with an entered proxy sends nothing past it, with a browser tab to restore", async () => {
  test.setTimeout(180_000);
  const target = await recordingTarget();
  const proxy = await passwordProxy(target.port);
  // Every name leads here when it is asked for directly, whatever the protocol.
  let direct = 0;
  const sockets = new Set<Socket>();
  const everywhere = createServer((socket) => { direct += 1; sockets.add(socket); socket.on("error", () => undefined); socket.end(); });
  await new Promise<void>((resolve) => { everywhere.listen(0, "127.0.0.1", resolve); });
  const launchArgs = ["--use-mock-keychain", "--no-proxy-server", `--host-resolver-rules=MAP * 127.0.0.1:${(everywhere.address() as AddressInfo).port}, EXCLUDE 127.0.0.1`];
  let context: SeededElectronContext | undefined;
  try {
    const settings = buildLlmSettings("openai", "gpt-4.1");
    settings.appearance = buildE2eBaseSettings(true, "en").appearance;
    context = await launchSeededElectron({ settings, seedApiKey: true, sessionTitle: "Proxy", historyRows: [{ role: "user", content: "Hello" }], launchArgs });
    const { app, page, userDataDir, tempHome, aveHome } = context;
    const saved = await page.evaluate(({ port, user }) => (window as unknown as { ave: { permission: { upstreamProxySet(patch: object): Promise<{ ok?: boolean }> } } })
      .ave.permission.upstreamProxySet({ mode: "manual", manualUrl: `http://127.0.0.1:${port}`, ...user }), { port: proxy.port, user: PROXY_USER });
    expect(saved).toMatchObject({ ok: true });
    await openUserBrowserTab(page);
    await typeAddress(page, "http://tab.x.test/restored");
    await expect.poll(() => target.proxied).toContain("GET /restored");
    await quitElectron(app);

    // The recording works, and the second start begins with an empty one.
    target.proxied.length = 0;
    direct = 0;
    context.app = await launchElectron({
      args: [MAIN_ENTRY, `--user-data-dir=${userDataDir}`, "--no-sandbox", ...launchArgs],
      env: buildIsolatedElectronEnv({ HOME: tempHome, USERPROFILE: tempHome, AVE_HOME: aveHome, AVE_DEV: "1", AVE_E2E: "1", AVE_MAIN_ENTRY: MAIN_ENTRY, NODE_ENV: "test" }),
      timeout: 30_000,
    });
    await (await context.app.firstWindow()).getByTestId("main-toolbar").first().waitFor({ timeout: 60_000 });
    await expect.poll(() => target.proxied, { timeout: 30_000 }).toContain("GET /restored");
    await context.app.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 5_000); }));
    expect(direct).toBe(0);
    expect(target.direct).toEqual([]);
    // Without the proxy the same start would be seen: a session that goes direct reaches the recording.
    await context.app.evaluate(async ({ session }) => {
      const other = session.fromPartition("direct-control");
      await other.setProxy({ mode: "direct" });
      await other.fetch("http://control.x.test/").catch(() => undefined);
    });
    expect(direct).toBeGreaterThan(0);
  } finally {
    if (context) await teardownSeededElectron(context, { terminate: true });
    for (const socket of sockets) socket.destroy();
    everywhere.close();
    await proxy.close();
    await target.close();
  }
});
