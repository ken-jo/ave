import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { assert, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { setConversationsIn } from "../app-state.js";
import * as contract from "../../contract/app-contract.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { REMOTE_CALLS, REMOTE_EMPTY_ANSWERS } from "../../shared/remote-environment-access.js";
import { decodeRemote, encodeRemote } from "../../shared/remote-environment-wire.js";
import { createRemoteEnvironments } from "../remote-environments.js";
import { takePressFromAfar } from "../remote-press.js";
import { APP_RESTART_ERROR_KEYS, type AppRelaunchError } from "../../shared/app-relaunch.js";

const { CHANNELS, SETTINGS, PERMISSIONS } = contract;
const main = vi.hoisted(() => ({ listeners: new Map<string, (event: object, ...args: unknown[]) => void>() }));
vi.mock("electron", () => ({
  ipcMain: { on: (channel: string, listener: never) => { main.listeners.set(channel, listener); }, handle: vi.fn() },
}));
const shells = vi.hoisted(() => ({ running: 0, hold: vi.fn() }));
vi.mock("../terminal/pty-manager.js", () => ({ countRunningTerminals: () => shells.running, holdTerminalOutput: shells.hold }));
vi.mock("../remote-environment-window.js", () => ({ openRemoteWindow: vi.fn() }));

class FakeWindow extends EventEmitter {
  gone = false;
  readonly webContents = { send: vi.fn() };
  isDestroyed() { return this.gone; }
  destroy() {
    this.gone = true;
    this.emit("closed");
  }
}

function setup() {
  const windows: FakeWindow[] = [];
  const environments = createRemoteEnvironments({
    appearance: () => DEFAULT_SETTINGS.appearance,
    openWindow: async () => {
      const window = new FakeWindow();
      windows.push(window);
      return window as never;
    },
  });
  const pairing = new AbortController();
  const session = {
    environment: { id: "laptop", name: "Laptop", ended: pairing.signal, remoteUser: {} as never },
    pageToken: "token", replaced: new AbortController().signal,
  };
  const post = async (path: string, body = "", headers: Record<string, string> = {}) => {
    const text = { value: "" };
    const res = Object.assign(new PassThrough(), { status: 0, writeHead(status: number) { this.status = status; return this; } });
    res.on("data", (part: Buffer) => { text.value += part.toString(); });
    await environments.answer({ method: "POST", headers } as never, res as unknown as ServerResponse, { path, session, body: Buffer.from(body) });
    return { res, text, lines: () => text.value.split("\n").filter(Boolean).map((line) => decodeRemote(line) as Record<string, unknown>) };
  };
  let page = "";
  let calls = 0;
  const batch = (first: number, ...asked: { id: string; channel: string; args: unknown[] }[]) =>
    post("call", [page, first, ...asked.map((each) => encodeRemote(each))].join("\n"));
  const call = (channel: string, ...args: unknown[]) => {
    calls += 1;
    return batch(calls, { id: channel, channel, args });
  };
  const sender = () => ({ sender: windows.at(-1)?.webContents });
  const reply = (id: string, value: unknown) => main.listeners.get(CHANNELS.remoteEnvironment.result)?.(sender(), { id, value });
  const event = (channel: string, ...args: unknown[]) => main.listeners.get(CHANNELS.remoteEnvironment.event)?.(sender(), channel, args);
  const open = async () => {
    const started = await post("start");
    await vi.waitFor(() => expect(started.text.value).not.toBe(""));
    const { at, page: opened } = JSON.parse(started.text.value) as { at: number; page: string };
    page = opened;
    calls = 0;
    return { at, stream: await post("events", String(at)) };
  };
  return { environments, windows, pairing, post, call, batch, reply, event, open };
}

const allNames = () => {
  const names = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string" && value.startsWith("ave:")) names.add(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  Object.values(contract).forEach(collect);
  return names;
};
const changedSettings = {
  ...DEFAULT_SETTINGS, activeChatModel: { kind: "none", reason: "no-model-selected" }, chat: { ...DEFAULT_SETTINGS.chat, systemPrompt: "mine alone" },
};

describe("a press at the other computer", () => {
  const { start } = CHANNELS.artifactShare;
  const setUpPressed = async () => {
    const there = setup();
    await there.open();
    const taken = () => takePressFromAfar(there.windows[0]?.webContents as never, start);
    const press = (id: string, headers = { "sec-ave-press": "1" }) => there.post("pressed", id, headers);
    return { ...there, taken, press };
  };

  it("counts once, for the call it was made for", async () => {
    const { press, call, taken } = await setUpPressed();
    expect((await press(start)).res.status).toBe(204);
    expect(taken()).toBe(false);
    await call(start, { share: {} });
    expect(taken()).toBe(true);
    expect(taken()).toBe(false);
    await call(start, { share: {} });
    expect(taken()).toBe(false);
  });

  it("is not taken from the page's own word, for another call, or a minute later", async () => {
    const { press, call, taken } = await setUpPressed();
    expect((await press(start, {} as never)).res.status).toBe(403);
    await call(start, {});
    expect(taken()).toBe(false);
    await press("another call");
    await call(start, {});
    expect(taken()).toBe(false);
    const now = vi.spyOn(Date, "now");
    onTestFinished(() => { now.mockRestore(); });
    const at = Date.now();
    await press(start);
    now.mockReturnValue(at + 61_000);
    await call(start, {});
    expect(taken()).toBe(false);
  });

  it.each([
    [PERMISSIONS.setConversationShellRoute, { sessionId: "chat", route: "host" }],
    [PERMISSIONS.updateSecuritySettings, { patch: { features: { osToolSandbox: false } } }],
  ])("is passed on for %s", async (channel, asked) => {
    const { press, call, windows } = await setUpPressed();
    await call(channel, asked);
    expect(takePressFromAfar(windows[0]?.webContents as never, channel)).toBe(false);
    await press(channel);
    await call(channel, asked);
    expect(takePressFromAfar(windows[0]?.webContents as never, channel)).toBe(true);
  });

  it("opens nothing else that asks for a press", async () => {
    const { press, call, windows } = await setUpPressed();
    await press(CHANNELS.artifactShare.stopOther);
    await call(CHANNELS.artifactShare.stopOther, {});
    expect(windows[0]?.webContents.send).not.toHaveBeenCalled();
    expect(takePressFromAfar(windows[0]?.webContents as never, CHANNELS.artifactShare.stopOther)).toBe(false);
  });
});

describe("the screen of an opened computer", () => {
  beforeEach(() => main.listeners.clear());

  it("refuses every name that is not on the list, without asking a handler", async () => {
    const { windows, call, open } = setup();
    const { stream } = await open();
    const refused = [...allNames()].filter((name) => !REMOTE_CALLS.has(name) && !REMOTE_EMPTY_ANSWERS.has(name));
    expect(refused.length).toBeGreaterThan(350);
    for (const name of refused) await call(name);
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(refused.length));
    expect(stream.lines().every(({ error }) => error === "only-at-this-computer")).toBe(true);
    expect(windows[0]?.webContents.send).not.toHaveBeenCalled();
  });

  it("allows no change of rules or mode, pairing, extension or settings by name", () => {
    const groups = [CHANNELS.approval, CHANNELS.ownComputers, CHANNELS.tailnetSharing, CHANNELS.remoteEnvironment, CHANNELS.plugins];
    const names = [...groups.flatMap((group) => Object.values(group)), PERMISSIONS.approvalSentenceSelect, PERMISSIONS.userApprovalRevoke, PERMISSIONS.setMode, PERMISSIONS.addRule, CHANNELS.settings.update, CHANNELS.chat.sessionDelete, CHANNELS.chat.guide];
    expect(names.filter((name) => REMOTE_CALLS.has(name as string))).toEqual([]);
  });

  it("carries an allowed call through its window and answers on the stream, settings filtered", async () => {
    const { windows, call, reply, open } = setup();
    const { stream } = await open();
    await call(CHANNELS.settings.get);
    expect(windows[0]?.webContents.send).toHaveBeenCalledWith(CHANNELS.remoteEnvironment.call, { id: CHANNELS.settings.get, channel: CHANNELS.settings.get, args: [] });
    reply(CHANNELS.settings.get, changedSettings);
    await call(CHANNELS.app.info);
    reply(CHANNELS.app.info, { version: "1", userDataPath: "/home/me" });
    await call(PERMISSIONS.sandboxCapability);
    reply(PERMISSIONS.sandboxCapability, { platform: "win32", homePrivacyError: { path: "/home/me", category: "acl", extraPrincipals: ["someone"] } });
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(3));
    expect(stream.text.value).not.toMatch(/mine alone|\/home\/me|someone/);
    reply("never-asked", "x");
    expect(stream.lines()).toHaveLength(3);
  });

  it("passes on only the listed events, settings filtered there too", async () => {
    const { event, open } = setup();
    const { stream } = await open();
    event(CHANNELS.ownComputers.changed, "secret output");
    event(CHANNELS.chat.stream, { text: "hello" });
    event(SETTINGS.updated, changedSettings);
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(2));
    expect(stream.lines()[0]).toMatchObject({ channel: CHANNELS.chat.stream, args: [{ text: "hello" }] });
    expect(stream.text.value).not.toMatch(/mine alone|secret output/);
  });

  it("changes of the security settings only the two for isolation, and shows how they stand here", async () => {
    const { windows, call, reply, open } = setup();
    const { stream } = await open();
    const channel = PERMISSIONS.updateSecuritySettings;
    const refused = [
      undefined, {}, { patch: {} }, { patch: { features: { includeEnclosingRepository: false } } }, { patch: { features: { shellEgressAsk: false } } },
      { patch: { features: { osToolSandbox: false, a2aRemoteReceiver: true } } },
      { patch: { features: { osToolSandbox: false }, system: { localApiServer: true } } },
    ];
    for (const asked of refused) await call(channel, asked);
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(refused.length));
    expect(stream.lines().every(({ error }) => error === "only-at-this-computer")).toBe(true);
    expect(windows[0]?.webContents.send).not.toHaveBeenCalled();

    await call(channel, { patch: { features: { osToolSandbox: false, pluginWorkerConfinement: true } } });
    expect(windows[0]?.webContents.send).toHaveBeenCalledOnce();
    reply(channel, { ...changedSettings, features: { ...DEFAULT_SETTINGS.features, osToolSandbox: false, pluginWorkerConfinement: true, a2aRemoteReceiver: true } });
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(refused.length + 1));
    expect(stream.lines().at(-1)).toMatchObject({ value: { features: { osToolSandbox: false, pluginWorkerConfinement: true, a2aRemoteReceiver: false } } });
    expect(stream.text.value).not.toContain("mine alone");
  });

  it("does not restart this computer's app, and says so to the dialog that offers it", async () => {
    const { windows, call, open } = setup();
    const { stream } = await open();
    await call(CHANNELS.app.relaunch);
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(1));
    const { value } = stream.lines()[0] as { value: { ok: boolean; error: AppRelaunchError } };
    expect([value.ok, APP_RESTART_ERROR_KEYS[value.error]]).toEqual([false, "formatIpcError.onlyAtThisComputer"]);
    expect(windows[0]?.webContents.send).not.toHaveBeenCalled();
  });

  it("takes no settings change but a layout of its own", async () => {
    const { windows, call, open } = setup();
    const { stream } = await open();
    await call(CHANNELS.settings.update, { system: { mainLayout: { version: 1 } } });
    await call(CHANNELS.settings.update, { system: { closeBehavior: "quit" } });
    await call(CHANNELS.settings.update, { llm: {}, system: { mainLayout: {} } });
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(3));
    expect(stream.lines().every(({ error }) => error === "only-at-this-computer")).toBe(true);
    // Its own arrangement is the page's, and is not saved here.
    await call(CHANNELS.settings.update, { system: { activeView: "home" } });
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(4));
    expect(stream.lines()[3]).toMatchObject({ value: { ok: true } });
    expect(windows[0]?.webContents.send).not.toHaveBeenCalled();
  });

  it("goes on where a lost connection stopped, in the same window", async () => {
    const { windows, event, open, post } = setup();
    const { at, stream } = await open();
    event(CHANNELS.chat.stream, 1);
    await vi.waitFor(() => expect(stream.lines()).toHaveLength(1));
    stream.res.destroy();
    await vi.waitFor(() => expect(stream.res.closed).toBe(true));
    event(CHANNELS.chat.stream, 2);
    expect(windows[0]?.gone).toBe(false);
    const again = await post("events", String(at + 1));
    event(CHANNELS.chat.stream, 3);
    await vi.waitFor(() => expect(again.lines().map(({ args }) => args)).toEqual([[2], [3]]));
    expect(windows).toHaveLength(1);
  });

  it("carries out calls in their order, each of them once, also when their answer was lost", async () => {
    const { windows, batch, open } = setup();
    await open();
    const asked = ["a", "b", "c"].map((id) => ({ id, channel: CHANNELS.chat.abort, args: [id] }));
    await batch(1, ...asked.slice(0, 2));
    const again = await batch(1, ...asked);
    expect(again.res.status).toBe(202);
    expect(windows[0]?.webContents.send.mock.calls.map(([, { id }]) => id)).toEqual(["a", "b", "c"]);
  });

  it("does not take a call of a page that is gone", async () => {
    const { windows, post, open } = setup();
    await open();
    const late = await post("call", ["another-page", 1, encodeRemote({ id: "a", channel: CHANNELS.chat.abort, args: [] })].join("\n"));
    expect(late.res.status).toBe(409);
    expect(windows[0]?.webContents.send).not.toHaveBeenCalled();
  });

  it("shows a running terminal to a page that loads again, once", async () => {
    const { call, reply, event, open, post } = setup();
    const shell = { tabId: "terminal:one", lane: "manual", terminalSessionId: "a".repeat(32) };
    const print = (chunk: string) => event(CHANNELS.terminal.data, { ...shell, chunk });
    const spawn = async (answer: object) => {
      await call(CHANNELS.terminal.spawn, { tabId: shell.tabId, lane: "manual", purpose: "workspace" });
      reply(CHANNELS.terminal.spawn, { ok: true, tabId: shell.tabId, session: shell, blockMarkerToken: "m", ...answer });
    };
    const first = await open();
    await spawn({ replayed: false });
    print("$ ");
    await vi.waitFor(() => expect(first.stream.lines()).toHaveLength(2));
    const [, output] = first.stream.lines();
    expect(output).toMatchObject({ channel: CHANNELS.terminal.data, args: [{ ...shell, chunk: "$ " }] });
    expect((await post("seen", String(output?.at))).res.status).toBe(204);
    // What was confirmed is not kept: a page cannot go back to before it, and one that has it goes on.
    expect((await post("events", String(Number(output?.at) - 1))).res.status).toBe(409);
    expect((await post("events", String(output?.at))).res.status).toBe(200);

    const again = await open();
    print("make\n");
    await spawn({ replayed: true, scrollback: "$ make\n" });
    print("done");
    await vi.waitFor(() => expect(again.stream.lines()).toHaveLength(2));
    expect(again.stream.lines()[0]).toMatchObject({ value: { scrollback: "$ make\n" } });
    expect(again.stream.lines()[1]).toMatchObject({ args: [{ chunk: "done" }] });
  });

  it("keeps the window of a closed view while a shell runs in it", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { shells.running = 0; vi.useRealTimers(); });
    shells.running = 1;
    const { windows, open } = setup();
    const { stream } = await open();
    stream.res.destroy();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(windows[0]?.gone).toBe(false);
    shells.running = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(windows[0]?.gone).toBe(true);
  });

  it("says what is open from a computer, also after its view closed, and tells of each change once", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { shells.running = 0; vi.useRealTimers(); });
    const { environments, pairing, event, open } = setup();
    const changed = vi.fn();
    environments.subscribe(changed);
    expect(environments.use("laptop")).toBeNull();
    const { stream } = await open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(environments.use("laptop")).toEqual({ connected: true, conversations: false, terminals: 0 });
    expect(environments.use("studio")).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    shells.running = 1;
    event(CHANNELS.chat.sessionsChanged);
    event(CHANNELS.chat.sessionsChanged);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(changed).toHaveBeenCalledTimes(2);
    stream.res.destroy();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(environments.use("laptop")).toEqual({ connected: false, conversations: false, terminals: 1 });
    pairing.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(environments.use("laptop")).toBeNull();
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it("names after its view closed only a conversation whose turn still runs, and nothing once it has ended", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { setConversationsIn(null); vi.useRealTimers(); });
    let running = true;
    setConversationsIn(() => ({ begun: true, running }));
    const { environments, windows, open } = setup();
    const changed = vi.fn();
    environments.subscribe(changed);
    const { stream } = await open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(environments.use("laptop")).toEqual({ connected: true, conversations: true, terminals: 0 });
    stream.res.destroy();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(environments.use("laptop")).toEqual({ connected: false, conversations: true, terminals: 0 });
    changed.mockClear();
    running = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(changed).toHaveBeenCalledOnce();
    expect(environments.use("laptop")).toBeNull();
    // The window itself still waits for the page to come back.
    expect(windows[0]?.gone).toBe(false);
  });

  it("ends the window of a closed view once no conversation is left in it", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { setConversationsIn(null); vi.useRealTimers(); });
    let left = true;
    setConversationsIn(() => ({ begun: left, running: false }));
    const { windows, open, post } = setup();
    const { stream } = await open();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(windows[0]?.gone).toBe(false);
    stream.res.destroy();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(windows[0]?.gone).toBe(false);
    left = false;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(windows[0]?.gone).toBe(true);
    // The page that comes back loads again and gets a window of its own.
    expect((await post("events", "0")).res.status).toBe(409);
    await open();
    expect(windows).toHaveLength(2);
  });

  it("sends a message once, however often it is asked for, and answers each time", async () => {
    const { windows, batch, reply, open } = setup();
    await open();
    const message = { input: "Hello", sendRequestId: "message-1" };
    const send = (id: string, number: number) => batch(number, { id, channel: CHANNELS.chat.send, args: [message] });
    await send("a", 1);
    // The page loaded again before the answer came, and the person sent the same once more.
    const { stream } = await open();
    await send("b", 1);
    reply("a", { ok: true });
    await send("c", 2);
    await vi.waitFor(() => expect(stream.lines().map(({ id, value }) => ({ id, value }))).toEqual([
      { id: "b", value: { ok: true } }, { id: "c", value: { ok: true } },
    ]));
    expect(windows[0]?.webContents.send).toHaveBeenCalledOnce();
  });

  it("makes a page load again that missed too much, or whose window is gone", async () => {
    const { windows, event, open, post } = setup();
    const { at, stream } = await open();
    stream.res.destroy();
    for (let part = 0; part < 10; part += 1) event(CHANNELS.chat.stream, "x".repeat(1024 * 1024));
    expect((await post("events", String(at))).res.status).toBe(409);
    expect((await post("events", "nothing")).res.status).toBe(409);
    windows[0]?.destroy();
    expect((await post("events", String(at + 10))).res.status).toBe(409);
    await open();
    expect(windows).toHaveLength(2);
  });

  it("closes the window and the stream when the pairing is cut", async () => {
    const { windows, pairing, open } = setup();
    const { stream } = await open();
    pairing.abort();
    const [window] = windows;
    assert(window);
    expect(window.gone).toBe(true);
    expect(stream.res.destroyed).toBe(true);
  });
});
