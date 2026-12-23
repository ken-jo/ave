/** Runs Ave's screen in a browser view on another computer: stands in for the part of Electron that its unchanged preload uses,
 * and carries what goes through it to the opened computer. Loads before the renderer. */
import { CHANNELS } from "./contract/app-contract.js";
import { MAIN_WINDOW_ROLE_QUERY_KEY, REMOTE_MAIN_WINDOW_ROLE } from "./shared/main-window-role.js";
import { createRemoteCallLine } from "./shared/remote-call-line.js";
import {
  decodeRemote, REMOTE_PAGE_START_META, REMOTE_PAGE_TOKEN_HEADER, type RemotePageStart, type RemoteStreamLine,
} from "./shared/remote-environment-wire.js";

type Listener = (event: object, ...args: unknown[]) => void;
type PreloadFile = (module: { exports: unknown }, exports: unknown, require: (id: string) => unknown, process: object, global: unknown) => void;

const RETRY_MS = 1_000;
/** The opened computer writes at least every 15 seconds. */
const SILENT_MS = 40_000;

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
const invokeError = (channel: string, error: string) => new Error(`Error invoking remote method '${channel}': ${error}`);

function receive(line: RemoteStreamLine): void {
  at = line.at;
  if ("channel" in line) {
    for (const listener of [...listeners.get(line.channel) ?? []]) listener({}, ...line.args);
    return;
  }
  const call = waiting.get(line.id);
  waiting.delete(line.id);
  if ("error" in line) call?.reject(invokeError(call.channel, line.error));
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
        return;
      }
      // Its window there is gone, or too much was missed.
      if (response.status === 409) return location.reload();
      if (!response.ok || !response.body) throw new Error("no-stream");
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
    return (await post("call", `${page}\n${body}`, line.signal)).status;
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
  calls += 1;
  const id = `${pagePrefix}-${calls}`;
  return new Promise((resolve, reject) => {
    waiting.set(id, { channel, resolve, reject });
    ask({ id, channel, args });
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
