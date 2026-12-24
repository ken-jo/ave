/** Runs Ave's screen in a browser view on another computer: stands in for the part of Electron that its unchanged preload uses,
 * and carries what goes through it to the opened computer. Loads before the renderer. */
import { CHANNELS } from "./contract/app-contract.js";
import { MAIN_WINDOW_ROLE_QUERY_KEY, REMOTE_MAIN_WINDOW_ROLE, REMOTE_REFUSAL_EVENT } from "./shared/main-window-role.js";
import { parseTerminalDataEvent } from "./shared/terminal-session.js";
import { REMOTE_PRESSED_CALLS, REMOTE_REFUSALS_SAID } from "./shared/remote-environment-access.js";
import { createRemoteCallLine } from "./shared/remote-call-line.js";
import {
  decodeRemote, ONLY_AT_THIS_COMPUTER, REMOTE_PAGE_START_META, REMOTE_PAGE_TOKEN_HEADER, REMOTE_PRESS_PATH, type RemotePageStart, type RemoteStreamLine,
} from "./shared/remote-environment-wire.js";

type Listener = (event: object, ...args: unknown[]) => void;
type PreloadFile = (module: { exports: unknown }, exports: unknown, require: (id: string) => unknown, process: object, global: unknown) => void;

const RETRY_MS = 1_000;
/** The opened computer writes at least every 15 seconds. */
const SILENT_MS = 40_000;
const CONFIRM_CHARS = 64 * 1024;
const CONFIRM_MS = 1_000;
/** A page that is not drawn, in a hidden or covered window, may have no idle time: the shell must not wait long for it. */
const DRAWING_MS = 100;
/** Keeps the confirmations of a flood well below the requests that the opened computer takes in a minute. */
const CONFIRM_PAUSE_MS = 40;
const REFUSAL_MS = 4_000;
const TOO_MANY = 429;

const start = decodeRemote(document.querySelector(`meta[name="${REMOTE_PAGE_START_META}"]`)?.getAttribute("content") ?? "null") as RemotePageStart;
const address = new URL(location.href);
address.searchParams.set(MAIN_WINDOW_ROLE_QUERY_KEY, REMOTE_MAIN_WINDOW_ROLE);
history.replaceState(null, "", address);

const waiting = new Map<string, { readonly channel: string; readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void }>();
const listeners = new Map<string, Set<Listener>>();
const pagePrefix = crypto.randomUUID().slice(0, 8);
let calls = 0;
let at = 0;
let page = "";
const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const post = (path: string, body = "", signal?: AbortSignal) => fetch(`./${path}`, {
  method: "POST", signal: signal ?? null, headers: { "content-type": "application/json", [REMOTE_PAGE_TOKEN_HEADER]: start.pageToken }, body,
});
/** Whether the line down is there. Without it nobody sees what a key does, so none is taken for a shell. */
let connected = false;
function bar(testId: string, text: string, background: string): HTMLElement {
  const element = document.createElement("div");
  element.setAttribute("role", "status");
  element.dataset.testid = testId;
  element.textContent = text;
  Object.assign(element.style, {
    position: "fixed", top: "8px", left: "50%", transform: "translateX(-50%)", zIndex: "2147483647", padding: "6px 14px", borderRadius: "8px",
    font: "13px system-ui", color: "#fff", background, pointerEvents: "none",
  });
  return element;
}
const broken = bar("connection-broken", start.brokenText, "#8a3b00");
const refusal = bar("refused-from-afar", start.refusedText, "#33475f");
let refusalOver: ReturnType<typeof setTimeout> | undefined;
function sayRefusal(): void {
  clearTimeout(refusalOver);
  document.body.append(refusal);
  refusalOver = setTimeout(() => refusal.remove(), REFUSAL_MS);
}
window.addEventListener(REMOTE_REFUSAL_EVENT, sayRefusal);
// A link opens in a page of the opened computer; here the window would only stop it.
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!link || event.defaultPrevented || link.origin === location.origin) return;
  event.preventDefault();
  sayRefusal();
});
function setConnected(value: boolean): void {
  connected = value;
  if (value) broken.remove();
  else document.body.append(broken);
}

/** Terminal output that arrived and that the opened computer does not know to be here; it sends no more than a little ahead. */
let unconfirmed = 0;
let confirming = false;
let enough = () => {};
async function confirmOutput(): Promise<void> {
  confirming = true;
  while (unconfirmed > 0) {
    if (unconfirmed < CONFIRM_CHARS) await Promise.race([pause(CONFIRM_MS), new Promise<void>((resolve) => { enough = resolve; })]);
    // Drawing comes first, so that a flood does not pile up here instead.
    await new Promise<void>((resolve) => { requestIdleCallback(() => resolve(), { timeout: DRAWING_MS }); });
    unconfirmed = 0;
    const answer = await post("seen", String(at), line.signal).catch(() => null);
    await pause(answer?.ok ? CONFIRM_PAUSE_MS : RETRY_MS);
    // Lost on a line that stands: without it the rest would not come. A new line tells it by itself.
    if (!answer?.ok && connected) unconfirmed += 1;
  }
  confirming = false;
}
function took(chars: number): void {
  unconfirmed += chars;
  if (unconfirmed >= CONFIRM_CHARS) enough();
  if (!confirming) void confirmOutput();
}

/** Opens the window there that this page works through; nothing can be asked before. */
const begun = (async () => {
  for (;;) {
    const response = await post("start").catch(() => null);
    if (response?.ok) {
      ({ at, page } = await response.json() as { at: number; page: string });
      return;
    }
    if (response) throw new Error("remote-environment-unreachable");
    await pause(RETRY_MS);
  }
})();

/** As Electron words it; some callers read the part behind the name. */
/** A refusal reads as a sentence wherever the screen shows it. */
const invokeError = (channel: string, error: string) =>
  new Error(error === ONLY_AT_THIS_COMPUTER ? start.refusedText : `Error invoking remote method '${channel}': ${error}`);

function receive(line: RemoteStreamLine): void {
  at = line.at;
  if ("channel" in line) {
    for (const listener of [...listeners.get(line.channel) ?? []]) listener({}, ...line.args);
    const output = line.channel === CHANNELS.terminal.data ? parseTerminalDataEvent(line.args[0]) : null;
    if (output) took(output.chunk.length);
    return;
  }
  const call = waiting.get(line.id);
  waiting.delete(line.id);
  if ("error" in line) {
    if (line.error === ONLY_AT_THIS_COMPUTER && REMOTE_REFUSALS_SAID.has(call?.channel ?? "")) sayRefusal();
    call?.reject(invokeError(call.channel, line.error));
  }
  else call?.resolve(line.value);
}

async function follow(): Promise<void> {
  await begun;
  for (;;) {
    const silent = new AbortController();
    let timer = setTimeout(() => silent.abort(), SILENT_MS);
    try {
      const response = await post("events", String(at), silent.signal);
      if (response.status === 401) {
        document.body.textContent = start.endedText;
        Object.assign(document.body.style, { display: "grid", placeItems: "center", minHeight: "100vh", font: "15px system-ui" });
        return;
      }
      // Its window there is gone, or too much was missed.
      if (response.status === 409) return location.reload();
      if (!response.ok || !response.body) throw new Error("no-stream");
      setConnected(true);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(timer);
        timer = setTimeout(() => silent.abort(), SILENT_MS);
        const lines = (rest + value).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) if (line) receive(decodeRemote(line) as RemoteStreamLine);
      }
    } catch {
      // The connection is gone; what happens there goes on and is read once it is back.
    } finally {
      clearTimeout(timer);
    }
    setConnected(false);
    line.abort();
    line = new AbortController();
    await pause(RETRY_MS);
  }
}

/** Aborted once the line down is known to be gone: a request on the same line would only wait. */
let line = new AbortController();
const ask = createRemoteCallLine({
  post: async (body) => {
    await begun;
    const { status } = await post("call", `${page}\n${body}`, line.signal);
    if (status === TOO_MANY) throw new Error("later");
    return status;
  },
  again: () => pause(RETRY_MS),
  refused(ids) {
    for (const id of ids) {
      const call = waiting.get(id);
      waiting.delete(id);
      call?.reject(invokeError(call.channel, "remote-environment-unreachable"));
    }
  },
});

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  // Its output is kept at the opened computer as long as the shell runs.
  if (channel === CHANNELS.terminal.keep) return Promise.resolve({ ok: true });
  if (channel === CHANNELS.terminal.input && !connected) return Promise.resolve({ ok: false, error: "not-connected" });
  const pressed = REMOTE_PRESSED_CALLS.has(channel);
  // Kept for a line that comes back, it would be carried out long after the press.
  if (pressed && !connected) return Promise.reject(invokeError(channel, "not-connected"));
  calls += 1;
  const id = `${pagePrefix}-${calls}`;
  return new Promise((resolve, reject) => {
    waiting.set(id, { channel, resolve, reject });
    const send = () => ask({ id, channel, args });
    // Without the press the opened computer refuses the call.
    if (pressed) void post(`${REMOTE_PRESS_PATH}?call=${id}`, "", line.signal).then(send, send);
    else send();
  });
}

const off = (channel: string, listener: Listener) => {
  listeners.get(channel)?.delete(listener);
  return ipcRenderer;
};
const on = (channel: string, listener: Listener) => {
  listeners.set(channel, (listeners.get(channel) ?? new Set()).add(listener));
  return ipcRenderer;
};
const ipcRenderer = {
  invoke, on, off, addListener: on, removeListener: off,
  once(channel: string, listener: Listener) {
    const once: Listener = (...event) => {
      off(channel, once);
      listener(...event);
    };
    return on(channel, once);
  },
  removeAllListeners(channel: string) {
    listeners.delete(channel);
    return ipcRenderer;
  },
  // Only native parts of a window on that computer are told without an answer.
  send() {},
  sendSync: (channel: string) => channel === CHANNELS.settings.initialAppearance ? start.initialAppearance : undefined,
};
const electron = {
  ipcRenderer,
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { Reflect.set(globalThis, name, api); } },
  webUtils: { getPathForFile: () => "" },
  webFrame: { setZoomFactor() {}, getZoomFactor: () => 1 },
};

const { avePreloadFiles } = globalThis as unknown as { avePreloadFiles: Record<string, PreloadFile> };
const loaded = new Map<string, unknown>([["electron", electron], ["node:crypto", { randomUUID: () => crypto.randomUUID() }]]);
const process = { platform: start.platform, argv: [], env: {}, versions: {} };
function load(id: string): unknown {
  if (loaded.has(id)) return loaded.get(id);
  const run = avePreloadFiles[id];
  if (!run) throw new Error(`Preload part is not available from afar: ${id}`);
  const module = { exports: {} as unknown };
  run(module, module.exports, load, process, globalThis);
  loaded.set(id, module.exports);
  return module.exports;
}
follow().catch(() => { document.body.textContent = start.endedText; });
load("./preload.cjs");
