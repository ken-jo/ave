/** Serves this computer's screen to the paired computers that opened it, and carries their calls and events. */
import { ipcMain, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RemoteEnvironmentIngress, RemoteEnvironmentRequest } from "../api/tailnet-remote-environment.js";
import { CHANNELS, PERMISSIONS, SETTINGS } from "../contract/app-contract.js";
import type { RendererSettingsSnapshot } from "../ipc/domains/settings.js";
import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import { type MainLayoutSnapshot, parseMainLayout } from "../shared/main-layout.js";
import { parseTerminalDataEvent, parseTerminalExitEvent } from "../shared/terminal-session.js";
import { remoteCallAllowed, REMOTE_EMPTY_ANSWERS, REMOTE_EVENTS, REMOTE_PRESSED_CALLS } from "../shared/remote-environment-access.js";
import { decodeRemote, encodeRemote, ONLY_AT_THIS_COMPUTER, REMOTE_PRESS_HEADER, REMOTE_PRESS_PATH, type RemoteCall, type RemoteStreamLine } from "../shared/remote-environment-wire.js";
import type { RemoteUse } from "../shared/own-computers.js";
import type { AppearanceSettings } from "../shared/appearance-settings.js";
import type { MainWindow } from "./main-window-host.js";
import type { RemoteEnvironment } from "./remote-environment-admission.js";
import { sendScreenDocument, sendScreenFile } from "./remote-environment-files.js";
import { settingsForRemoteScreen } from "./remote-environment-settings.js";
import { hasConversations, hasRunningConversation } from "./app-state.js";
import { openRemoteWindow } from "./remote-environment-window.js";
import { notePressFromAfar } from "./remote-press.js";
import { RemoteTerminalOutput } from "./remote-terminal-output.js";
import { countRunningTerminals, holdTerminalOutput } from "./terminal/pty-manager.js";

const log = createLogger("remote-environment");

/** What a page can miss and still go on; beyond it the page starts again from the saved conversations. */
const MAX_KEPT_BYTES = 8 * 1024 * 1024;
const ALIVE_EVERY_MS = 15_000;
const MAX_KEPT_MESSAGES = 200;
/** How long a call may be on its way after its press: it carries the whole artifact. */
const PRESS_WAITS_MS = 60_000;
/** What a page arranges for itself; nothing of it is saved at this computer. */
const OF_THE_PAGE: ReadonlySet<string> = new Set([
  "activeView", "sidebarState", "sidebarWidth", "sidePanelWidth", "sidePanelFileTreeWidth", "sidePanelSplitPreviewPercent",
  "sidePanelSplitSubagentPercent", "projectSelection", "lastViewByProject", "recentProjectRoots", "expandedProjectRoots", "homeSeenAtByProject",
  "homeSeenAtAll",
]);
/** How long the window of a closed view waits before it looks whether it is still needed. */
const UNSEEN_MS = 10 * 60_000;
/** How soon the change of what is open shows at this computer. */
const USE_CHANGE_MS = 250;
const CLOSED_VIEW_CHECK_MS = 2_000;
type CallAnswer = { readonly value: unknown } | { readonly error: string };
type WithoutPlace<T> = T extends unknown ? Omit<T, "at"> : never;

export interface RemoteEnvironments {
  readonly answer: RemoteEnvironmentIngress["answer"];
  /** What a paired computer has open here. */
  use(pairingId: string): RemoteUse | null;
  subscribe(listener: () => void): void;
}

/** One opened screen: its window here, and the stream to its page. */
class OpenScreen {
  private at = 0;
  private kept: { readonly at: number; readonly line: string }[] = [];
  private keptBytes = 0;
  private stream: ServerResponse | null = null;
  /** The name each unanswered call asked for; only its answer leaves this computer. */
  readonly unanswered = new Map<string, string>();
  /** The last press at the other computer and the one call it was made for. */
  press: { readonly id: string; readonly at: number } | null = null;
  /** The page that may ask, and the number of its last call that was carried out. */
  page = "";
  done = 0;
  /** Messages by the id their sender gave them, with the answer once there is one. A repeated one is not sent again. */
  readonly messages = new Map<string, { asked: string[]; answer?: CallAnswer }>();

  readonly terminals: RemoteTerminalOutput;
  private unseen: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly window: MainWindow, readonly environment: RemoteEnvironment) {
    const windowId = window.id;
    this.terminals = new RemoteTerminalOutput({
      send: (event) => this.push({ channel: "chunk" in event ? CHANNELS.terminal.data : CHANNELS.terminal.exit, args: [event] }),
      hold: (tabId, held) => holdTerminalOutput(tabId, windowId, held),
    });
    window.on("closed", () => {
      this.terminals.clear();
      this.endStream();
      clearTimeout(this.unseen);
    });
    this.waitForPage();
  }

  /** Without a page this window stays only for the conversations and running shells in it; the page that comes back later opens another. */
  private waitForPage(): void {
    clearTimeout(this.unseen);
    this.unseen = setTimeout(() => {
      if (this.window.isDestroyed()) return;
      if (this.keepsWork()) this.waitForPage();
      else this.window.destroy();
    }, UNSEEN_MS);
    this.unseen.unref();
  }

  private keepsWork(): boolean {
    return hasConversations(this.window.webContents) || countRunningTerminals(this.window.id) > 0;
  }

  /** What is open from the other computer; null when nothing is. */
  use(): RemoteUse | null {
    if (this.window.isDestroyed()) return null;
    const connected = this.stream !== null;
    const conversations = connected ? hasConversations(this.window.webContents) : hasRunningConversation(this.window.webContents);
    const terminals = countRunningTerminals(this.window.id);
    return connected || conversations || terminals > 0 ? { connected, conversations, terminals } : null;
  }

  /** A new page starts here; what the one before it missed is of no use to it. */
  startPage(): { at: number; page: string } {
    this.page = randomUUID();
    this.done = 0;
    this.kept = [];
    this.unanswered.clear();
    this.keptBytes = 0;
    this.terminals.clear();
    this.endStream();
    return { at: this.at, page: this.page };
  }

  /** Gives the place of the line. */
  push(entry: WithoutPlace<RemoteStreamLine>): number {
    this.at += 1;
    const line = `${encodeRemote({ at: this.at, ...entry })}\n`;
    this.kept.push({ at: this.at, line });
    this.keptBytes += line.length;
    while (this.keptBytes > MAX_KEPT_BYTES && this.kept.length > 1) this.keptBytes -= this.kept.shift()?.line.length ?? 0;
    this.stream?.write(line);
    // A page that cannot follow comes back for the rest.
    if (this.stream && this.stream.writableLength > MAX_KEPT_BYTES) this.endStream();
    return this.at;
  }

  /** The page has everything up to `at`: none of it is asked for again. */
  acknowledge(at: number): void {
    if (!Number.isSafeInteger(at) || at > this.at) return;
    while (this.kept[0] && this.kept[0].at <= at) this.keptBytes -= this.kept.shift()?.line.length ?? 0;
    this.terminals.acknowledge(at);
  }

  /** False when lines after `from` are gone. */
  connect(res: ServerResponse, from: number): boolean {
    const [first] = this.kept;
    if (!Number.isSafeInteger(from) || from > this.at || from < (first ? first.at - 1 : this.at)) return false;
    this.endStream();
    this.stream = res;
    clearTimeout(this.unseen);
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff" });
    res.write("\n");
    for (const { at, line } of this.kept) if (at > from) res.write(line);
    this.terminals.connect(from);
    const alive = setInterval(() => {
      if (this.terminals.stuck()) this.endStream();
      else res.write("\n");
    }, ALIVE_EVERY_MS);
    res.once("close", () => {
      clearInterval(alive);
      if (this.stream && this.stream !== res) return;
      this.stream = null;
      this.terminals.disconnect();
      if (!this.window.isDestroyed()) this.waitForPage();
    });
    return true;
  }

  private endStream(): void {
    const ending = this.stream;
    this.stream = null;
    ending?.destroy();
  }
}

const isCall = (value: unknown): value is RemoteCall => isRecord(value)
  && typeof value.id === "string" && value.id.length <= 64 && typeof value.channel === "string" && Array.isArray(value.args);

/** The id a sender gave its message; the phone page has the same protection by its own ids. */
function messageId(channel: string, [message]: readonly unknown[]): string | undefined {
  const id = channel === CHANNELS.chat.send && isRecord(message) ? message.sendRequestId : undefined;
  return typeof id === "string" ? id : undefined;
}

/** The page's id, the number of the first call, then one call a line. */
function readCalls(body: Buffer): { page: string; first: number; calls: RemoteCall[] } | null {
  try {
    const [page = "", number, ...lines] = body.toString("utf8").split("\n");
    const first = Number(number);
    const calls = lines.map(decodeRemote);
    return Number.isSafeInteger(first) && first > 0 && calls.length > 0 && calls.every(isCall) ? { page, first, calls } : null;
  } catch {
    return null;
  }
}

export function createRemoteEnvironments({ appearance, openWindow = openRemoteWindow }: {
  readonly appearance: () => AppearanceSettings;
  readonly openWindow?: typeof openRemoteWindow;
}): RemoteEnvironments {
  const screens = new Map<RemoteEnvironment, Promise<OpenScreen>>();
  const byContents = new Map<WebContents, OpenScreen>();
  const layouts = new WeakMap<RemoteEnvironment, MainLayoutSnapshot>();
  const listeners = new Set<() => void>();
  let useTold = "[]";
  let useChecked: ReturnType<typeof setTimeout> | undefined;
  const checkUse = () => {
    if (useChecked) return;
    useChecked = setTimeout(() => {
      useChecked = undefined;
      const uses = [...byContents.values()].map((screen) => [screen.environment.id, screen.use()] as const);
      // Nothing tells when the last turn of a closed view has ended.
      if (uses.some(([, use]) => use && !use.connected && use.conversations)) setTimeout(checkUse, CLOSED_VIEW_CHECK_MS).unref();
      const present = JSON.stringify(uses);
      if (present === useTold) return;
      useTold = present;
      for (const listener of listeners) listener();
    }, USE_CHANGE_MS);
  };

  const forPage = (screen: OpenScreen, channel: string, value: unknown): unknown => {
    if ((channel === CHANNELS.settings.get || channel === SETTINGS.updated || channel === PERMISSIONS.updateSecuritySettings) && isRecord(value) && isRecord(value.llm)) {
      return settingsForRemoteScreen(value as unknown as RendererSettingsSnapshot, layouts.get(screen.environment));
    }
    if (channel === CHANNELS.app.info && isRecord(value)) return { ...value, userDataPath: "" };
    // Names a folder of this computer and the accounts on it.
    if (channel === PERMISSIONS.sandboxCapability && isRecord(value)) return { ...value, homePrivacyError: undefined };
    return value;
  };

  ipcMain.on(CHANNELS.remoteEnvironment.result, ({ sender }, answer: { id: string; value?: unknown; error?: string }) => {
    const screen = byContents.get(sender);
    if (!screen) return;
    checkUse();
    const given: CallAnswer = answer.error === undefined ? { value: answer.value } : { error: answer.error };
    const message = [...screen.messages.values()].find(({ asked }) => asked[0] === answer.id);
    if (message && !message.answer) {
      message.answer = given;
      for (const id of message.asked.slice(1)) screen.push({ id, ...given });
    }
    const channel = screen.unanswered.get(answer.id);
    if (channel === undefined) return;
    screen.unanswered.delete(answer.id);
    screen.push({ id: answer.id, ...("error" in given ? given : { value: forPage(screen, channel, given.value) }) });
    if (channel === CHANNELS.terminal.spawn && isRecord(answer.value) && answer.value.ok === true && typeof answer.value.tabId === "string") {
      screen.terminals.opened(answer.value.tabId, answer.value.replayed === true && answer.value.scrollback !== undefined);
    }
  });
  ipcMain.on(CHANNELS.remoteEnvironment.event, ({ sender }, channel: string, args: readonly unknown[]) => {
    const screen = byContents.get(sender);
    if (!screen) return;
    const output = channel === CHANNELS.terminal.data ? parseTerminalDataEvent(args[0]) : null;
    const exit = channel === CHANNELS.terminal.exit ? parseTerminalExitEvent(args[0]) : null;
    // Output of a shell changes nothing in what is open.
    if (!output) checkUse();
    if (output) screen.terminals.data(output);
    else if (exit) screen.terminals.exit(exit);
    else if (REMOTE_EVENTS.includes(channel)) screen.push({ channel, args: args.map((arg) => forPage(screen, channel, arg)) });
  });

  const openScreen = async (environment: RemoteEnvironment): Promise<OpenScreen> => {
    const window = await openWindow(environment);
    const contents = window.webContents;
    const screen = new OpenScreen(window, environment);
    byContents.set(contents, screen);
    window.on("closed", () => {
      byContents.delete(contents);
      screens.delete(environment);
      checkUse();
    });
    // Closing the window stops the turns of its conversations and its terminals.
    const close = () => { if (!window.isDestroyed()) window.destroy(); };
    if (environment.ended.aborted) close();
    else environment.ended.addEventListener("abort", close, { once: true });
    return screen;
  };
  const screenOf = (environment: RemoteEnvironment): Promise<OpenScreen> => {
    const existing = screens.get(environment);
    if (existing) return existing;
    const opening = openScreen(environment);
    screens.set(environment, opening);
    void opening.catch(() => screens.delete(environment));
    return opening;
  };

  const keepLayout = (environment: RemoteEnvironment, args: readonly unknown[]): boolean => {
    const [patch] = args;
    const system = isRecord(patch) && Object.keys(patch).length === 1 && isRecord(patch.system) ? patch.system : null;
    if (!system) return false;
    if (Object.keys(system).every((name) => OF_THE_PAGE.has(name))) return true;
    if (Object.keys(system).length !== 1) return false;
    const layout = parseMainLayout(system.mainLayout);
    if (layout.ok) layouts.set(environment, layout.layout);
    return layout.ok;
  };

  const call = (screen: OpenScreen, { id, channel, args }: RemoteCall): void => {
    if (REMOTE_EMPTY_ANSWERS.has(channel)) {
      screen.push({ id, value: REMOTE_EMPTY_ANSWERS.get(channel) });
      return;
    }
    if (channel === CHANNELS.settings.update && keepLayout(screen.environment, args)) {
      screen.push({ id, value: { ok: true } });
      return;
    }
    if (!remoteCallAllowed(channel, args)) {
      log.debug({ channel }, "refused from another computer");
      screen.push({ id, error: ONLY_AT_THIS_COMPUTER });
      return;
    }
    const message = messageId(channel, args);
    if (message !== undefined) {
      const known = screen.messages.get(message);
      if (known?.answer) {
        screen.push({ id, ...known.answer });
        return;
      }
      if (known) {
        known.asked.push(id);
        return;
      }
      screen.messages.set(message, { asked: [id] });
      for (const oldest of screen.messages.keys()) {
        if (screen.messages.size <= MAX_KEPT_MESSAGES) break;
        screen.messages.delete(oldest);
      }
    }
    const [asked] = args;
    if (isRecord(asked) && typeof asked.tabId === "string") {
      // Without a replay the page still has this terminal, and its output goes on.
      if (channel === CHANNELS.terminal.spawn && asked.replay !== false) screen.terminals.opening(asked.tabId);
      if (channel === CHANNELS.terminal.kill) screen.terminals.close(asked.tabId);
    }
    if (REMOTE_PRESSED_CALLS.has(channel) && screen.press?.id === id) {
      if (Date.now() - screen.press.at <= PRESS_WAITS_MS) notePressFromAfar(screen.window.webContents, channel);
      screen.press = null;
    }
    screen.unanswered.set(id, channel);
    screen.window.webContents.send(CHANNELS.remoteEnvironment.call, { id, channel, args } satisfies RemoteCall);
  };

  const answerRequest = async (req: IncomingMessage, res: ServerResponse, { path, session, body }: RemoteEnvironmentRequest): Promise<void> => {
    const { environment } = session;
    const answer = (status: number, content?: object) => {
      res.writeHead(status, { "cache-control": "no-store", ...(content && { "content-type": "application/json" }) }).end(content && JSON.stringify(content));
    };
    if (req.method === "GET") {
      if (path === "") {
        return sendScreenDocument(res, {
          pageToken: session.pageToken, platform: process.platform, endedText: t("remoteEnvironment.ended"), brokenText: t("remoteEnvironment.broken"),
          refusedText: t("formatIpcError.onlyAtThisComputer"),
          initialAppearance: { ok: true, appearance: appearance(), glass: "unsupported" },
        });
      }
      if (!await sendScreenFile(req, res, path)) answer(404);
      return;
    }
    if (path === "start") return answer(200, (await screenOf(environment)).startPage());
    const screen = await screens.get(environment);
    // The window of this page is gone: it has to load again.
    if (!screen || screen.window.isDestroyed()) return answer(409);
    if (path === "events") {
      if (!screen.connect(res, Number(body.toString("utf8")))) return answer(409);
      res.once("close", checkUse);
      checkUse();
      return;
    }
    if (path === "seen") {
      screen.acknowledge(Number(body.toString("utf8")));
      return answer(204);
    }
    if (path === REMOTE_PRESS_PATH) {
      if (req.headers[REMOTE_PRESS_HEADER] === undefined) return answer(403);
      screen.press = { id: body.toString("utf8"), at: Date.now() };
      return answer(204);
    }
    if (path !== "call") return answer(404);
    const asked = readCalls(body);
    if (!asked) return answer(400);
    // Left over from a page that is gone; its numbers mean nothing to the present one.
    if (asked.page !== screen.page) return answer(409);
    for (const [index, each] of asked.calls.entries()) {
      const number = asked.first + index;
      if (number <= screen.done) continue;
      screen.done = number;
      call(screen, each);
    }
    answer(202);
  };
  return {
    answer: answerRequest,
    use: (pairingId) => [...byContents.values()].find(({ environment }) => environment.id === pairingId)?.use() ?? null,
    subscribe: (listener) => { listeners.add(listener); },
  };
}
