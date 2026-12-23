import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request as httpRequest } from "node:http";
import { type AddressInfo, createServer as createNetServer, type Socket } from "node:net";
import { once } from "node:events";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { createOwnComputerSender } from "../../../src/main/own-computer-sender.js";
import type { OwnComputerRecords } from "../../../src/main/own-computer-records.js";
import { modelToolCall } from "./browser-execute-call.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, MAIN_ENTRY, teardownSeededElectron } from "./seeded-electron.js";

const OWNER = "owner@example.test";
const OFFICE = "https://office.example.ts.net";

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Plays Tailscale Serve: adds the caller's login, and the page comes from the office's own address. */
async function startServe(officePort: number) {
  const sockets = new Set<Socket>();
  const down = { now: false };
  const server = createServer((req, res) => {
    if (down.now) return void req.socket.destroy();
    const headers = { ...req.headers, host: new URL(OFFICE).host, "tailscale-user-login": OWNER };
    if (headers.origin !== undefined) headers.origin = OFFICE;
    const forwarded = httpRequest({ port: officePort, host: "127.0.0.1", path: req.url, method: req.method, headers }, (answer: IncomingMessage) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    forwarded.on("error", () => res.destroy());
    res.on("close", () => forwarded.destroy());
    req.pipe(forwarded);
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cutLine() {
      down.now = true;
      for (const socket of sockets) socket.destroy();
    },
    mend() { down.now = false; },
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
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
      secrets: { read: (key) => saved.get(key) ?? null, write: (key, value) => { saved.set(key, value); } },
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

const MODEL = "remote-environment-model";
/** `begin` is said at once, `text` when it is there. */
type Answer = { readonly begin?: string; readonly text: string | Promise<string>; readonly call?: readonly [name: string, args: Record<string, unknown>] };

/** Answers each message by its text, and knows whether the app still waits for the answer. */
async function startModel(answers: Readonly<Record<string, Answer>>) {
  const asked = new Set<string>();
  const dropped = new Set<string>();
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const { messages = [], tools = [] } = JSON.parse(Buffer.concat(parts).toString("utf8")) as { messages?: { role: string; content: unknown }[]; tools?: unknown[] };
    const typed = JSON.stringify(messages.filter(({ role }) => role === "user").at(-1)?.content ?? "");
    const name = tools.length === 0 ? undefined : Object.keys(answers).find((text) => typed.includes(text));
    const answer: Answer = (name === undefined ? undefined : answers[name]) ?? { text: "ok" };
    const send = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: "e2e", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (name !== undefined) {
      asked.add(name);
      res.on("close", () => { if (!res.writableEnded) dropped.add(name); });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (answer.call && messages.at(-1)?.role !== "tool") {
      const call = modelToolCall(...answer.call);
      send({ role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null);
      send({}, "tool_calls");
    } else {
      if (answer.begin) send({ role: "assistant", content: answer.begin }, null);
      send({ role: "assistant", content: await answer.text }, null);
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    asked: (name: string) => asked.has(name),
    dropped: (name: string) => dropped.has(name),
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function later<T>() {
  let settle: (value: T) => void = () => undefined;
  const value = new Promise<T>((resolve) => { settle = resolve; });
  return { value, settle };
}

test("a paired computer opens this one, works and answers there as the remote user, hands conversations over, and is out when it is cut off", async () => {
  test.setTimeout(240_000);
  const testInfo = test.info();
  const outside = testInfo.outputPath("outside.txt");
  const [duringBreak, untilCut] = [later<string>(), later<string>()];
  const model = await startModel({
    "Hello from the laptop": { text: "First answer from the office." },
    "And one more": { text: duringBreak.value },
    "Write the file": { call: ["write_file", { path: outside, content: "written there\n" }], text: "The file is written." },
    "Ask me": { call: ["ask_user_question", { questions: [{ question: "Which one?", choices: ["The first", "The second"] }] }], text: "The first, then." },
    "Write another": { call: ["write_file", { path: testInfo.outputPath("another.txt"), content: "too\n" }], text: "Another is written." },
    "Write a third": { call: ["write_file", { path: testInfo.outputPath("third.txt"), content: "three\n" }], text: "A third is written." },
    "A long one": { begin: "It begins well.", text: untilCut.value },
  });
  const settings = buildLlmSettings("openai-compatible", MODEL);
  settings.appearance = buildE2eBaseSettings(true, "ko").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;

  const bin = testInfo.outputPath("cli");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === "win32" ? "tailscale.exe" : "tailscale"), "", { mode: 0o700 });
  const port = await freePort();
  const office = await launchSeededElectron({
    mainEntry: fileURLToPath(new URL("./tailnet-phone-cli-fixture.mjs", import.meta.url)),
    sessionTitle: "Talk at the office", historyRows: [{ role: "user", content: "Only at the office", createdAt: Date.now() }],
    settings, launchArgs: process.platform === "linux" ? ["--password-store=basic"] : [],
    launchEnv: {
      PATH: [bin, ...(process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"])].join(delimiter),
      AVE_REMOTE_ENVIRONMENT: "1",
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
  const serve = await startServe(port);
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
      const view = new BrowserWindow({ width: 1280, height: 860, show: false, focusable: false, webPreferences: { partition: "laptop", sandbox: true, backgroundThrottling: false } });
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
      const rows = laptop.locator(".xterm-rows").first();
      const text = async () => await rows.textContent() ?? "";
      const type = async (line: string) => {
        await laptop.locator(".xterm-helper-textarea").first().focus();
        await laptop.keyboard.type(`${line}\n`);
      };
      await laptop.getByRole("button", { name: "새 터미널" }).first().click();
      await expect(laptop.locator(".xterm-helper-textarea").first()).toBeAttached({ timeout: 30_000 });
      await type("PS1='% '; clear; KEPT=7; echo pid-$$-");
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
      await type("yes 0123456789012345678901234567890123456789 | head -c 100000000; echo flood-$((1+1))-");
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

      const columns = async () => {
        await type("clear; echo columns-$(tput cols)-");
        await expect(rows).toContainText(/columns-\d+-/u);
        return Number(/columns-(\d+)-/u.exec(await text())?.[1]);
      };
      const wide = await columns();
      await laptop.setViewportSize({ width: 1000, height: 700 });
      await expect.poll(columns).toBeLessThan(wide);
      await laptop.setViewportSize({ width: 1280, height: 860 });
      await expect.poll(columns).toBe(wide);

      await type("clear; sleep 2; echo later-$((1+2))-");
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
      await laptop.getByRole("button", { name: "이번 대화 동안 허용", exact: true }).click();
      await expect(laptop.getByText("A third is written.")).toHaveCount(1);
      await say("Write a third");
      await expect(laptop.getByText("A third is written.")).toHaveCount(2);
    });

    await test.step("a question is asked there too", async () => {
      await say("Ask me");
      await laptop.getByTestId("ask-user-question-card").getByRole("option", { name: "The first" }).click();
      await expect(laptop.getByText("The first, then.")).toBeVisible();
      await expect(office.page.getByTestId("ask-user-question-card")).toHaveCount(0);
    });

    await test.step("it says that a card waits at the office", async () => {
      const tell = (waiting: boolean) => office.app.evaluate(({ webContents }, state) => {
        for (const contents of webContents.getAllWebContents()) contents.send("ave:chat:waits-at-computer", { chatGroupId: "main", waiting: state });
      }, waiting);
      await tell(true);
      await expect(laptop.getByTestId("approval-waiting-band")).toHaveText("연결한 컴퓨터 앞에서 답해야 할 질문이 있습니다.");
      await laptop.screenshot({ path: testInfo.outputPath("laptop-waits.png") });
      await tell(false);
      await expect(laptop.getByTestId("approval-waiting-band")).toHaveCount(0);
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
