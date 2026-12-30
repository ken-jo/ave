import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { createOwnComputerSender } from "../../../src/main/own-computer-sender.js";
import type { OwnComputerRecords } from "../../../src/main/own-computer-records.js";
import { later, MODEL, startModel } from "./answering-model.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { writePretendNgrok } from "./pretend-ngrok.js";
import { startServe } from "./pretend-serve.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, MAIN_ENTRY, teardownSeededElectron } from "./seeded-electron.js";

const OWNER = "owner@example.test";
const MADE_PAGE = '<h1>Sales of the office</h1><input style="width:200px;height:40px"><p>-</p>'
  + '<script>document.querySelector("input").oninput = (event) => { document.querySelector("p").textContent = "typed: " + event.target.value; };</script>';
const OFFICE = "https://office.example.ts.net";

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The asking side as it is in the app, with its records in memory: one app is enough. */
function createLaptop(officePort: number) {
  const saved = new Map<string, string>();
  let current: ReturnType<OwnComputerRecords["current"]> = { incoming: [], outgoing: [] };
  const records: OwnComputerRecords = {
    current: () => current,
    change: async (patch) => { current = { ...current, ...patch }; },
    used: () => undefined, subscribe: () => () => undefined, changed: () => undefined,
  };
  const at = (name: string) => ({ nodeId: `n${name}CNTRL`, name, online: true, origin: `https://${name}.example.ts.net` });
  return {
    records,
    sender: createOwnComputerSender({
      records, computers: async () => ({ self: at("laptop"), others: [at("office")] }) as never,
      secrets: { read: (key) => saved.get(key) ?? null, write: async (key, value, validate, committed) => { validate?.(); saved.set(key, value); committed?.(); } },
      send: async (_origin, path, body, key) => {
        const response = await fetch(`http://127.0.0.1:${officePort}/tailnet/v4/peers/${path}`, {
          method: "POST", body: JSON.stringify(body),
          headers: { "content-type": "application/json", "tailscale-user-login": OWNER, ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      },
    }),
  };
}

test("a paired computer opens this one, works and answers there as the remote user, hands conversations over, and is out when it is cut off", async () => {
  test.setTimeout(240_000);
  const testInfo = test.info();
  const outside = testInfo.outputPath("outside.txt");
  // Surely outside the project and the temp folders, which are allowed anyway.
  const beyond = await mkdtemp(join(homedir(), ".E2E-Remote-Write-"));
  const [duringBreak, untilCut] = [later<string>(), later<string>()];
  const model = await startModel({
    "Hello from the laptop": { text: "First answer from the office." },
    "And one more": { text: duringBreak.value },
    "Write the file": { call: ["write_file", { path: outside, content: "written there\n" }], text: "The file is written." },
    "Ask me": { call: ["ask_user_question", { questions: [{ question: "Which one?", choices: ["The first", "The second"] }] }], text: "The first, then." },
    "Make a page": { call: ["render_html", { title: "Sales page", html: MADE_PAGE }], text: "The page is made." },
    "Write another": { call: ["write_file", { path: testInfo.outputPath("another.txt"), content: "too\n" }], text: "Another is written." },
    "Write a third": { call: ["write_file", { path: join(beyond, "third.txt"), content: "three\n" }], text: "A third is written." },
    "Write it anew": { call: ["write_file", { path: join(beyond, "third.txt"), content: "anew\n" }], text: "It is written anew." },
    "A long one": { begin: "It begins well.", text: untilCut.value },
  });
  const settings = buildLlmSettings("openai-compatible", MODEL);
  settings.appearance = buildE2eBaseSettings(true, "ko").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;

  const bin = testInfo.outputPath("cli");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === "win32" ? "tailscale.exe" : "tailscale"), "", { mode: 0o700 });
  const { started } = await writePretendNgrok(bin, testInfo.outputPath("tunnels.txt"));
  const port = await freePort();
  const office = await launchSeededElectron({
    mainEntry: fileURLToPath(new URL("./tailnet-phone-cli-fixture.mjs", import.meta.url)),
    sessionTitle: "Talk at the office", historyRows: [{ role: "user", content: "Only at the office", createdAt: Date.now() }],
    settings, launchArgs: process.platform === "linux" ? ["--password-store=basic"] : [],
    launchEnv: {
      PATH: [bin, ...(process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"])].join(delimiter),
      AVE_TAILNET_FIXTURE_ENTRY: MAIN_ENTRY,
      AVE_TAILNET_FIXTURE_LOGIN: OWNER,
      AVE_TAILNET_FIXTURE_COMPUTERS: JSON.stringify({ "laptop.example.ts.net": port }),
      AVE_TAILNET_OBSERVER: "1",
      AVE_TAILNET_OBSERVER_AUTHORIZATION: "tailnet-identity",
      AVE_TAILNET_OBSERVER_PORT: String(port),
      AVE_TAILNET_PAIRED_SHARING: "1",
      AVE_TAILNET_WEB: "1",
      AVE_TAILNET_WEB_ORIGIN: OFFICE,
    },
  });
  const serve = await startServe({ to: port, host: new URL(OFFICE).host, login: OWNER });
  try {
    await office.page.evaluate(() => window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback"));
    const { sender, records } = createLaptop(port);
    const settingsPage = await openInlineSettings(office.app, office.page, "remote-surfaces");
    const pairing = sender.start("nofficeCNTRL");
    await settingsPage.getByTestId("own-computer-request").getByRole("button", { name: "허용" }).click();
    await pairing;
    const pairingId = records.current().outgoing[0]?.id ?? "";

    const enter = async () => {
      const opened = await sender.open(pairingId);
      if (!opened.ok) throw new Error(opened.error);
      const { pathname, search } = new URL(opened.url);
      return `${serve.origin}${pathname}${search}`;
    };
    const windowsBefore = await office.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    const address = await enter();
    const arriving = office.app.waitForEvent("window", { predicate: (page) => page.url().startsWith(serve.origin) || page.url() === "about:blank" });
    // A view like the laptop's: a store of its own and nothing of this app in it.
    await office.app.evaluate(async ({ BrowserWindow }, url) => {
      const view = new BrowserWindow({ width: 1280, height: 860, show: false, focusable: false, webPreferences: { partition: "laptop", sandbox: true, webviewTag: true, backgroundThrottling: false } });
      await view.loadURL(url);
    }, address);
    const laptop: Page = await arriving;
    const uncaught: string[] = [];
    laptop.on("pageerror", (error) => uncaught.push(error.message));
    const composer = laptop.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]').first();
    await expect(composer).toBeVisible({ timeout: 30_000 });
    expect(laptop.url()).toBe(`${serve.origin}/environment/?aveWindow=remote`);

    const say = async (text: string) => {
      await composer.fill(text);
      await composer.press("Enter");
    };
    const origin = laptop.evaluate(() => new Promise((resolve) => {
      window.aveApi.onChatStream((event) => { if (event.type === "user_message") resolve(event.origin); });
    }));
    await say("Hello from the laptop");
    await expect(laptop.getByText("First answer from the office.")).toBeVisible();
    await expect(office.page.getByText("First answer from the office.")).toHaveCount(0);
    // The office took it as the remote user's, not as typed at its own keyboard.
    expect(await origin).toBe("tailnet-surface");
    // Typed once, shown once.
    await expect(laptop.getByTestId("user-message-bubble")).toHaveCount(1);
    await laptop.screenshot({ path: testInfo.outputPath("laptop.png") });

    await test.step("the connection breaks while an answer is on its way", async () => {
      await say("And one more");
      await expect.poll(() => model.asked("And one more")).toBe(true);
      serve.cutLine();
      duringBreak.settle("Answered while nobody was connected.");
      await laptop.waitForTimeout(1_500);
      await expect(laptop.getByText("Answered while nobody was connected.")).toHaveCount(0);
      serve.mend();
      await expect(laptop.getByText("Answered while nobody was connected.")).toBeVisible();
    });

    await test.step("the page loads again and shows the same conversation", async () => {
      await laptop.reload();
      await expect(laptop.getByText("Answered while nobody was connected.")).toBeVisible({ timeout: 30_000 });
    });

    const once = (page: Page) => page.getByRole("button", { name: "한 번만 허용" });
    let shellPid = 0;
    await test.step("a person types into a terminal of the office", async () => {
      const windows = process.platform === "win32";
      const rows = laptop.locator(".xterm-rows").first();
      const text = async () => await rows.textContent() ?? "";
      const type = async (line: string) => {
        await laptop.locator(".xterm-helper-textarea").first().focus();
        await laptop.keyboard.type(`${line}\n`);
      };
      await laptop.getByRole("button", { name: "새 터미널" }).first().click();
      await expect(laptop.locator(".xterm-helper-textarea").first()).toBeAttached({ timeout: 30_000 });
      await type(windows ? "function prompt {'% '}; clear; $KEPT=7; echo \"pid-$PID-\"" : "PS1='% '; clear; KEPT=7; echo pid-$$-");
      await expect(rows).toContainText(/pid-\d+-/u, { timeout: 30_000 });
      shellPid = Number(/pid-(\d+)-/u.exec(await text())?.[1]);
      expect(() => process.kill(shellPid, 0)).not.toThrow();
      // No card, and nothing of it at the office.
      await expect(once(laptop)).toHaveCount(0);
      await expect(office.page.locator(".xterm")).toHaveCount(0);
      await laptop.screenshot({ path: testInfo.outputPath("laptop-terminal.png") });

      // 100 MB, with other calls answered meanwhile.
      // What is still in use, without what only waits to be collected.
      const memory = () => office.app.evaluate(() => {
        process.getBuiltinModule("v8").setFlagsFromString("--expose-gc");
        (process.getBuiltinModule("vm").runInNewContext("gc") as () => void)();
        const { heapUsed, external } = process.memoryUsage();
        return (heapUsed + external) / 2 ** 20;
      });
      const before = await memory();
      const began = Date.now();
      const flood = (megabytes: number, name: string) => type(windows
        ? `$b=('0123456789012345678901234567890123456789'+[char]10)*2500; 1..${Math.ceil(megabytes * 1_000_000 / 102_500)}|%{[Console]::Out.Write($b)}; echo "${name}-$(1+1)-"`
        : `yes 0123456789012345678901234567890123456789 | head -c ${megabytes}000000; echo ${name}-$((1+1))-`);
      await flood(100, "flood");
      let slowest = 0;
      let most = before;
      const over = async () => (await text()).includes("flood-2-");
      while (!await over()) {
        expect(Date.now() - began).toBeLessThan(120_000);
        slowest = Math.max(slowest, await laptop.evaluate(async () => {
          const asked = performance.now();
          await window.aveApi.getAppInfo();
          return performance.now() - asked;
        }));
        most = Math.max(most, await memory());
        await laptop.waitForTimeout(200);
      }
      const measured = `100 MB in ${Date.now() - began} ms; slowest other call ${Math.round(slowest)} ms; office main process ${Math.round(before)} to ${Math.round(most)} MB`;
      console.log(measured);
      expect(slowest, measured).toBeLessThan(2_000);
      expect(most - before, measured).toBeLessThan(30);

      // A window that is not drawn gives its page no idle time. The shell must not wait for it.
      await laptop.evaluate(() => {
        window.requestIdleCallback = (then, options) => window.setTimeout(() => then({ didTimeout: true, timeRemaining: () => 0 }), options?.timeout ?? 60_000);
      });
      const undrawn = Date.now();
      await flood(10, "undrawn");
      await expect(rows).toContainText("undrawn-2-", { timeout: 25_000 });
      console.log(`10 MB without idle time in ${Date.now() - undrawn} ms`);

      const columns = async () => {
        await type(windows ? "clear; echo \"columns-$([Console]::WindowWidth)-\"" : "clear; echo columns-$(tput cols)-");
        await expect(rows).toContainText(/columns-\d+-/u);
        return Number(/columns-(\d+)-/u.exec(await text())?.[1]);
      };
      const wide = await columns();
      // The window by its page: the office's own stays as it is.
      const resize = (width: number, height: number) => office.app.evaluate(({ BrowserWindow }, { origin, size }) => {
        BrowserWindow.getAllWindows().find(({ webContents }) => webContents.getURL().startsWith(origin))?.setContentSize(size[0] ?? 0, size[1] ?? 0);
      }, { origin: serve.origin, size: [width, height] });
      await resize(1000, 700);
      await expect.poll(columns).toBeLessThan(wide);
      await resize(1280, 860);
      await expect.poll(columns).toBeGreaterThanOrEqual(wide);

      await type(windows ? "clear; sleep 2; echo \"later-$(1+2)-\"" : "clear; sleep 2; echo later-$((1+2))-");
      serve.cutLine();
      await expect(laptop.getByTestId("connection-broken")).toBeVisible();
      await laptop.keyboard.type("echo typed-blind\n");
      await laptop.waitForTimeout(3_000);
      await expect(rows).not.toContainText("later-3-");
      await laptop.screenshot({ path: testInfo.outputPath("laptop-broken.png") });
      serve.mend();
      await expect(rows).toContainText("later-3-");
      await expect(laptop.getByTestId("connection-broken")).toHaveCount(0);
      await expect(rows).not.toContainText("typed-blind");

      await laptop.reload();
      await expect(rows).toContainText("later-3-", { timeout: 30_000 });
      expect((await text()).split("later-3-")).toHaveLength(2);
      await type("echo same-$KEPT-");
      await expect(rows).toContainText("same-7-");
      await laptop.screenshot({ path: testInfo.outputPath("laptop-terminal-again.png") });
      await laptop.getByText("Hello from the laptop").first().click();
    });
    await test.step("a card is answered on the screen that shows the conversation", async () => {
      await say("Write the file");
      await expect(once(laptop)).toBeVisible({ timeout: 30_000 });
      await expect(once(office.page)).toHaveCount(0);
      await laptop.screenshot({ path: testInfo.outputPath("laptop-card.png") });
      await once(laptop).click();
      await expect(laptop.getByText("The file is written.")).toBeVisible();
      expect(await readFile(outside, "utf8")).toBe("written there\n");
    });

    await test.step("what is allowed there for the conversation holds for it", async () => {
      await say("Write a third");
      await expect(once(laptop)).toBeVisible();
      const forConversation = laptop.getByRole("button", { name: "이번 대화 동안 허용", exact: true });
      // A card can keep the choice in the menu of its button, which then carries it.
      if (!await forConversation.isVisible()) {
        await laptop.getByTestId("approval-allow-menu").click();
        await laptop.getByRole("menuitem", { name: /^이번 대화 동안 허용/u }).click();
      }
      await forConversation.click();
      await expect(laptop.getByText("A third is written.")).toHaveCount(1);
      await say("Write it anew");
      await expect(laptop.getByText("It is written anew.")).toBeVisible();
      expect(await readFile(join(beyond, "third.txt"), "utf8")).toBe("anew\n");
    });

    await test.step("a question is asked there too", async () => {
      await say("Ask me");
      await laptop.getByTestId("ask-user-question-card").getByRole("option", { name: "The first" }).click();
      await expect(laptop.getByText("The first, then.")).toBeVisible();
      await expect(office.page.getByTestId("ask-user-question-card")).toHaveCount(0);
    });

    const openMadePage = async () => {
      const open = laptop.getByTestId("html-preview-open");
      // Finished work folds itself away, and the page's card with it.
      await expect(async () => {
        if (!await open.isVisible()) await laptop.getByRole("button", { name: /^작업 완료/u }).last().click({ timeout: 2_000 });
        await open.click({ timeout: 2_000 });
      }).toPass();
    };
    await test.step("a page made there opens here, takes the keyboard, and stays while the line is broken", async () => {
      await say("Make a page");
      await expect(laptop.getByText("The page is made.")).toBeVisible();
      await openMadePage();
      await expect(laptop.getByTestId("html-page-view")).toContainText("Sales page");
      const page = (script: string) => office.app.evaluate(({ webContents }, code) =>
        webContents.getAllWebContents().find((contents) => contents.getType() === "webview")?.executeJavaScript(code) as Promise<string>, script);
      await expect.poll(() => page("document.body.innerText")).toContain("Sales of the office");
      // Input made up for the outer page does not reach a page in it, so its keys are pressed in the page itself.
      const type = (text: string) => office.app.evaluate(({ webContents }, keys) => {
        const made = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
        for (const keyCode of keys) for (const type of ["keyDown", "char", "keyUp"] as const) made?.sendInputEvent({ type, keyCode });
      }, text);
      await laptop.getByTestId("html-page-webview").focus();
      await expect.poll(() => page("String(document.hasFocus())")).toBe("true");
      await page("document.querySelector('input').focus()");
      await type("twelve");
      await expect.poll(() => page("document.querySelector('p').textContent")).toBe("typed: twelve");
      await expect(composer).toHaveValue("");

      serve.cutLine();
      await laptop.waitForTimeout(1_500);
      await type("more");
      await expect.poll(() => page("document.querySelector('p').textContent")).toBe("typed: twelvemore");
      await laptop.screenshot({ path: testInfo.outputPath("laptop-page.png") });
      serve.mend();
      await composer.click();
      await laptop.keyboard.type("back");
      await expect(composer).toHaveValue("back");
      await composer.fill("");
      expect(await page("document.querySelector('p').textContent")).toBe("typed: twelvemore");

      await laptop.getByTestId("chat-side-panel-close").click();
    });

    await test.step("a link to the page is opened by the office, on a real press at the laptop alone, and both see and stop it", async () => {
      await openMadePage();
      await laptop.getByTestId("share-artifact-private").click();
      const dialog = laptop.getByTestId("artifact-share-dialog");
      await expect(dialog).toContainText("연결한 컴퓨터에서 ngrok 서버를 거쳐");
      const startIt = dialog.getByTestId("artifact-share-start");
      if (process.platform === "win32") {
        // The stand-in is a shell script; the two-app run covers Windows.
        await expect(dialog.getByTestId("ngrok-install-guide")).toContainText("연결한 컴퓨터에 ngrok을 설치하세요");
        await dialog.getByRole("button", { name: "취소" }).click();
        return;
      }
      expect(await office.app.evaluate(() => process.env.PATH?.split(":"))).toEqual([bin, "/usr/bin", "/bin"]);
      // The page's own word is not enough: here nothing in front of it vouches for the press yet.
      await startIt.click();
      await expect(dialog.getByTestId("artifact-share-failure")).toBeVisible();
      expect(await started()).toBe(0);

      // What the laptop's own Ave does for its view.
      await office.app.evaluate(({ session }) => {
        const own = session.fromPartition("laptop");
        own.webRequest.onBeforeRequest({ urls: ["http://*/*"] }, ({ url, webContentsId }, answer) => {
          const to = new URL(url);
          if (to.pathname !== "/environment/pressed" || webContentsId === undefined) return answer({ cancel: false });
          void own.fetch(to.origin + to.pathname, { method: "POST", headers: { "sec-ave-press": "1" }, body: to.searchParams.get("call") ?? "" })
            .finally(() => answer({ cancel: true }));
        });
      });
      await startIt.click();
      await expect(dialog.getByTestId("artifact-share-link")).toContainText("https://made-up.example/");
      expect(await started()).toBe(1);
      await laptop.screenshot({ path: testInfo.outputPath("laptop-share.png") });
      // The title band of the office says so, behind its first notice.
      const more = office.page.getByRole("button").filter({ has: office.page.getByTestId("toolbar-status-more") });
      await more.click();
      const officeSays = office.page.locator('[data-testid="toolbar-status-row"][data-status="artifact-share"]');
      await expect(officeSays).toContainText("임시 번호 6자리를 둘 다 아는 사람만");
      await office.page.screenshot({ path: testInfo.outputPath("office-share.png") });
      await officeSays.getByTestId("artifact-share-stop").click();
      await expect(dialog.getByTestId("artifact-share-ended")).toBeVisible();
      await expect(more).toHaveCount(0);

      await dialog.getByTestId("artifact-share-again").click();
      await startIt.click();
      await expect(more).toBeVisible();
      await dialog.getByTestId("artifact-share-dialog-stop").click();
      await expect(more).toHaveCount(0);
      expect(await started()).toBe(2);
      await dialog.getByRole("button", { name: "닫기" }).last().click();
      await laptop.getByTestId("chat-side-panel-close").click();
    });

    await test.step("it says that a card waits at the office", async () => {
      const tell = (waiting: boolean) => office.app.evaluate(({ webContents }, state) => {
        for (const contents of webContents.getAllWebContents()) contents.send("ave:chat:waits-at-computer", { chatGroupId: "main", waiting: state });
      }, waiting);
      await tell(true);
      await expect(laptop.getByTestId("waits-at-computer")).toHaveText("연결한 컴퓨터 앞에서 답해야 할 질문이 있습니다.");
      await laptop.screenshot({ path: testInfo.outputPath("laptop-waits.png") });
      await tell(false);
      await expect(laptop.getByTestId("waits-at-computer")).toHaveCount(0);
    });

    await test.step("a message sent without a line while the office takes the conversation comes back", async () => {
      await closeInlineSettings(office.app, office.page);
      await office.page.getByText("Hello from the laptop").first().click();
      await expect(office.page.getByTestId("new-chat-notice-dock")).toContainText("laptop에서 열려 있습니다.");
      serve.cutLine();
      await say("Not on its way");
      await office.page.getByTestId("new-chat-notice-dock").getByRole("button", { name: "여기로 가져오기" }).click();
      await expect(office.page.getByText("First answer from the office.")).toBeVisible();
      serve.mend();
      await expect(composer).toHaveValue("Not on its way", { timeout: 30_000 });
      await expect(laptop.getByTestId("new-chat-notice-dock")).toContainText("보내지 못한 메시지를 입력란에 다시 넣었습니다.");
      await expect(office.page.getByText("Not on its way")).toHaveCount(0);
      await laptop.screenshot({ path: testInfo.outputPath("laptop-not-sent.png") });
      await composer.fill("");
      await laptop.getByTestId("new-chat-notice-dock").getByRole("button", { name: "여기로 가져오기" }).click();
      await expect(laptop.getByText("First answer from the office.")).toBeVisible();
    });

    await test.step("the office takes the conversation with its waiting card", async () => {
      await say("Write another");
      await expect(once(laptop)).toBeVisible({ timeout: 30_000 });
      await closeInlineSettings(office.app, office.page);
      await office.page.getByText("Hello from the laptop").first().click();
      const notice = office.page.getByTestId("new-chat-notice-dock");
      await expect(notice).toContainText("laptop에서 열려 있습니다.");
      await office.page.screenshot({ path: testInfo.outputPath("office-elsewhere.png") });
      await notice.getByRole("button", { name: "여기로 가져오기" }).click();
      await expect(once(office.page)).toBeVisible();
      await expect(once(laptop)).toHaveCount(0);
      await expect(laptop.getByTestId("new-chat-notice-dock")).toContainText("연결한 컴퓨터에서 열려 있습니다.");
      await office.page.screenshot({ path: testInfo.outputPath("office-card.png") });
      await once(office.page).click();
      await expect(office.page.getByText("Another is written.")).toBeVisible();
    });

    await test.step("and the laptop has it back", async () => {
      await laptop.screenshot({ path: testInfo.outputPath("laptop-elsewhere.png") });
      await laptop.getByTestId("new-chat-notice-dock").getByRole("button", { name: "여기로 가져오기" }).click();
      await expect(laptop.getByText("Another is written.")).toBeVisible();
      await expect(office.page.getByTestId("new-chat-notice-dock")).toContainText("laptop에서 열려 있습니다.");
    });

    await test.step("cut off during an answer", async () => {
      await say("A long one");
      await expect(laptop.getByText("It begins well.")).toBeVisible();
      // Shown at the office by now, with what was said before; it was begun from the laptop all the same.
      await office.page.getByTestId("new-chat-notice-dock").getByRole("button", { name: "여기로 가져오기" }).click();
      await expect(office.page.getByText("It begins well.")).toBeVisible();
      await expect(office.page.getByText("A long one")).toHaveCount(1);
      await office.page.screenshot({ path: testInfo.outputPath("office-running.png") });
      const id = await office.page.evaluate(async () => {
        const read = await window.aveApi.ownComputers.snapshot();
        return read.ok ? read.snapshot.incoming[0]?.id ?? "" : "";
      });
      // The person's click; without a fresh one nothing is cut.
      await office.page.mouse.click(5, 5);
      expect(await office.page.evaluate((computer) => window.aveApi.ownComputers.cut(computer), id)).toEqual({ ok: true });
      await expect(laptop.getByText("연결이 끝났습니다.")).toBeVisible();
      await expect.poll(() => model.dropped("A long one")).toBe(true);
      await expect.poll(() => { try { return process.kill(shellPid, 0); } catch { return false; } }).toBe(false);
      untilCut.settle("Too late.");
      await expect.poll(() => office.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)).toBe(windowsBefore + 1);
      await expect(sender.open(pairingId)).resolves.toEqual({ ok: false, error: "not-paired" });
      expect(await laptop.evaluate(() => fetch("/environment/start", { method: "POST" }).then(({ status }) => status))).toBe(401);
    });
    expect(uncaught).toEqual([]);
  } finally {
    await teardownSeededElectron(office);
    await serve.close();
    await model.close();
    await rm(beyond, { recursive: true, force: true });
  }
});

test("an answer in the second tile goes on while the window loads again", async () => {
  test.setTimeout(120_000);
  const rest = later<string>();
  const model = await startModel({ "Tell me more": { begin: "It begins beside.", text: rest.value } });
  const settings = buildLlmSettings("openai-compatible", MODEL);
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  const office = await launchSeededElectron({ sessionTitle: "First", historyRows: [{ role: "user", content: "In the first tile", createdAt: Date.now() }], settings });
  try {
    const { page } = office;
    await page.evaluate(() => window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback"));
    await page.getByTestId("pane-split").first().click();
    await page.getByTestId("pane-split-row").click();
    const beside = page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]').last();
    await expect(page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]')).toHaveCount(2);
    await beside.fill("Tell me more");
    await beside.press("Enter");
    await expect(page.getByText("It begins beside.")).toBeVisible();
    // The layout is saved a moment after it changes.
    await page.waitForTimeout(1_500);
    await page.reload();
    await expect(page.getByText("It begins beside.")).toBeVisible({ timeout: 30_000 });
    expect(model.dropped("Tell me more")).toBe(false);
    await page.screenshot({ path: test.info().outputPath("second-tile.png") });
    rest.settle(" And it ends.");
    await expect(page.getByText("It begins beside. And it ends.")).toBeVisible();
    await expect(page.getByTestId("user-message-bubble").filter({ hasText: "Tell me more" })).toHaveCount(1);
  } finally {
    await teardownSeededElectron(office);
    await model.close();
  }
});
