import { expect, test } from "@playwright/test";
import { deferred } from "../../../src/__tests__/support/deferred.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { browserTargetId } from "./browser-native-target.js";
import {
  reviewPage,
  startReviewSite,
  typeAddress,
} from "./browser-review-fixture.js";
import { type ScriptedStep, startScriptedModel } from "./scripted-model.js";
import {
  buildE2eBaseSettings,
  buildLlmSettings,
  launchSeededElectron,
  type SeededElectronContext,
  setWindowSize,
  teardownSeededElectron,
} from "./seeded-electron.js";

const SESSION_COOKIE = "fixture-session=synthetic-account";
const FORM = '<link rel="icon" href="data:,"><form method="post" action="/login">'
  + '<input type="hidden" name="account" value="fixture-user">'
  + '<input type="hidden" name="password" value="fixture-password">'
  + '<button id="login" type="submit">Sign in</button></form>';

test("hands login to the human and keeps the session when the agent resumes", async () => {
  test.setTimeout(120_000);
  const requests: { path: string; authenticated: boolean }[] = [];
  let ctx: SeededElectronContext | undefined;
  let closeModel: (() => Promise<void>) | undefined;
  const handoff = deferred<ScriptedStep>();
  const site = await startReviewSite((request, response, url) => {
    const authenticated = request.headers.cookie?.split(/;\s*/).includes(SESSION_COOKIE) === true;
    requests.push({ path: url.pathname, authenticated });
    if (url.pathname === "/login" && request.method === "POST") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        const credentials = new URLSearchParams(body);
        if (credentials.get("account") !== "fixture-user" || credentials.get("password") !== "fixture-password") {
          response.writeHead(403).end();
          return;
        }
        response.writeHead(303, {
          location: "/signed-in",
          "set-cookie": `${SESSION_COOKIE}; Path=/; HttpOnly; SameSite=Lax`,
        }).end();
      });
      return true;
    }
    if (url.pathname === "/login") return reviewPage(response, FORM, "Fixture login");
    if (url.pathname === "/protected" && !authenticated) {
      response.writeHead(401).end();
      return true;
    }
    return reviewPage(response, '<link rel="icon" href="data:,"><h1>Fixture account</h1>');
  });
  try {
    const steps: (ScriptedStep | Promise<ScriptedStep>)[] = [
      { tool: "browser_tab_new", args: { url: `${site.base}/login` } }, handoff.promise,
    ];
    const model = await startScriptedModel(steps);
    closeModel = model.close;
    const settings = buildLlmSettings("openai-compatible", model.model);
    settings.appearance = buildE2eBaseSettings(true, "en").appearance;
    (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
    ctx = await launchSeededElectron({
      historyRows: [{ role: "user", content: "Login handoff fixture", createdAt: Date.now() }],
      sessionTitle: "Login handoff fixture",
      seedApiKey: true,
      settings,
    });
    const { app, page } = ctx;
    await setWindowSize(app, 1280, 800, page);
    // Main publishes done after turn cleanup and releases the conversation before the next send.
    const completedTurns = await page.evaluateHandle(() => {
      const streamIds = new Set<number>();
      window.aveApi.onChatStream(event => {
        if (event.type === "done" && event.streamId !== undefined) streamIds.add(event.streamId);
      });
      return streamIds;
    });
    const waitForCompletedTurns = (count: number) =>
      expect.poll(() => completedTurns.evaluate(streamIds => streamIds.size)).toBe(count);
    await page.evaluate(async () => {
      const mode = await window.ave.permission.setMode("allow");
      const reviewer = await window.ave.permission.reviewerDispatch("mode disabled");
      if (!mode.ok || !reviewer.ok) throw new Error("Fixture tool permission setup failed");
    });
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    const composer = page.getByTestId("pane-cell:main").getByTestId(TEST_IDS.composerTextarea);
    const send = async (prompt: string) => {
      await composer.fill(prompt);
      await composer.press("Enter");
    };
    const control = (targetUrl: string) => page.evaluate(async (url) => {
      const tabs = window.aveApi.browserTabs;
      if (!tabs) throw new Error("Browser control is unavailable");
      return (await tabs.getState()).tabs.find(tab => tab.url === url);
    }, targetUrl);

    const loginUrl = `${site.base}/login`;
    await send("Open the fixture login page.");
    await page.getByTestId("browser-site-approval-card").getByRole("button", { name: "Allow this site for this conversation (open and fetch)", exact: true }).click();
    // Keep the first turn in flight until the handoff so turn-end cleanup cannot idle the tab.
    await expect.poll(() => model.toolResults()).toHaveLength(1);
    await expect.poll(() => control(loginUrl)).toMatchObject({ mode: "agent-active" });
    const active = await control(loginUrl);
    if (!active?.owner) throw new Error("Agent tab owner is unavailable");
    const { tabId, owner } = active;
    expect(requests[0]).toEqual({ path: "/login", authenticated: false });
    const targetId = await browserTargetId(app, loginUrl);

    await page.getByTestId("agent-browser-control-stop").click();
    await expect.poll(() => control(loginUrl)).toMatchObject({ tabId, owner, mode: "human-paused", lease: null });
    handoff.resolve({ text: "Login page reached." });
    await waitForCompletedTurns(1);
    expect(await control(loginUrl)).toMatchObject({ tabId, owner, mode: "human-paused", lease: null });
    expect(await browserTargetId(app, loginUrl)).toBe(targetId);
    // Route human input directly to the guest, as the background window has no OS focus.
    await app.evaluate(async ({ webContents }, id) => {
      const guest = webContents.fromId(id);
      if (!guest) throw new Error("Login guest is unavailable");
      const point = await guest.executeJavaScript(`(() => {
        const rect = document.getElementById("login").getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`) as { x: number; y: number };
      const attach = !guest.debugger.isAttached();
      if (attach) guest.debugger.attach("1.3");
      try {
        await guest.debugger.sendCommand("Input.dispatchMouseEvent", { ...point, type: "mousePressed", button: "left", clickCount: 1 });
        await guest.debugger.sendCommand("Input.dispatchMouseEvent", { ...point, type: "mouseReleased", button: "left", clickCount: 1 });
      } finally {
        if (attach && guest.debugger.isAttached()) guest.debugger.detach();
      }
    }, targetId);
    await expect.poll(() => requests).toContainEqual({ path: "/signed-in", authenticated: true });
    const humanUrl = `${site.base}/manual`;
    await typeAddress(page, humanUrl);
    await expect.poll(() => control(humanUrl)).toMatchObject({ tabId, owner, mode: "human-paused", lease: null });
    expect(await browserTargetId(app, humanUrl)).toBe(targetId);

    const protectedUrl = `${site.base}/protected`;
    const paused = await control(humanUrl);
    expect(paused).toMatchObject({ tabId, owner, mode: "human-paused", lease: null });
    if (!paused) throw new Error("Paused tab is unavailable");
    await expect(page.getByTestId("chat-side-panel-browser-address")).toHaveValue(humanUrl);

    const requestsBeforeResume = model.requests().length;
    await page.getByTestId("agent-browser-control-resume").click();
    await expect.poll(() => control(humanUrl)).toMatchObject({ tabId, owner, mode: "agent-active" });
    expect((await control(humanUrl))?.generation).toBeGreaterThan(paused.generation);
    expect(model.requests()).toHaveLength(requestsBeforeResume);

    steps.splice(1, 1,
      { tool: "browser_snapshot", args: { tabId } },
      { tool: "browser_navigate", args: { tabId, url: protectedUrl } },
      { text: "Resumed navigation checked." },
    );
    await send("Read the current page and open the protected fixture.");
    await expect.poll(() => model.requests().length).toBeGreaterThan(requestsBeforeResume);
    const firstResumedRequest = model.requests()[requestsBeforeResume];
    expect(JSON.stringify(firstResumedRequest?.filter(message => message.role === "user"))
      .split("The user returned control of this tab.")).toHaveLength(2);
    const approveAction = page.getByTestId("user-owned-surface-confirm");
    await approveAction.click();
    await expect.poll(() => model.toolResults()).toHaveLength(2);
    await expect(approveAction).toBeVisible();
    expect(requests.filter(request => request.path === "/protected")).toEqual([]);
    const beforeNavigation = requests.length;
    await approveAction.click();
    await waitForCompletedTurns(2);
    expect(model.toolResults()).toHaveLength(3);
    expect(requests.slice(beforeNavigation).filter(request => request.path === "/protected"))
      .toContainEqual({ path: "/protected", authenticated: true });
    await expect.poll(() => control(protectedUrl)).toMatchObject({ tabId, owner });
    expect(await browserTargetId(app, protectedUrl)).toBe(targetId);
    await test.info().attach("login-handoff-requests", {
      body: JSON.stringify(requests),
      contentType: "application/json",
    });
  } finally {
    handoff.resolve({ text: "Fixture closed." });
    await Promise.all([
      closeModel?.(),
      ctx && teardownSeededElectron(ctx),
      new Promise<void>((resolve, reject) => {
        site.server.close(error => error ? reject(error) : resolve());
        site.server.closeAllConnections();
      }),
    ]);
  }
});
