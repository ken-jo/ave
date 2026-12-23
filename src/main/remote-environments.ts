/** Serves this computer's screen to the paired computers that opened it, and carries their calls and events. */
import { ipcMain, type WebContents } from "electron";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RemoteEnvironmentIngress, RemoteEnvironmentRequest } from "../api/tailnet-remote-environment.js";
import { CHANNELS, PERMISSIONS, SETTINGS } from "../contract/app-contract.js";
import type { RendererSettingsSnapshot } from "../ipc/domains/settings.js";
import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";
import { type MainLayoutSnapshot, parseMainLayout } from "../shared/main-layout.js";
import { REMOTE_CALLS, REMOTE_EMPTY_ANSWERS, REMOTE_EVENTS } from "../shared/remote-environment-access.js";
import { decodeRemote, encodeRemote, type RemoteCall, type RemoteStreamLine } from "../shared/remote-environment-wire.js";
import type { AppearanceSettings } from "../shared/appearance-settings.js";
import type { MainWindow } from "./main-window-host.js";
import type { RemoteEnvironment } from "./remote-environment-admission.js";
import { sendScreenDocument, sendScreenFile } from "./remote-environment-files.js";
import { settingsForRemoteScreen } from "./remote-environment-settings.js";
import { openRemoteWindow } from "./remote-environment-window.js";

const log = createLogger("remote-environment");

/** What a page can miss and still go on; beyond it the page starts again from the saved conversations. */
const MAX_KEPT_BYTES = 8 * 1024 * 1024;
const ALIVE_EVERY_MS = 15_000;
type WithoutPlace<T> = T extends unknown ? Omit<T, "at"> : never;

/** One opened screen: its window here, and the stream to its page. */
class OpenScreen {
  private at = 0;
  private kept: { readonly at: number; readonly line: string }[] = [];
  private keptBytes = 0;
  private stream: ServerResponse | null = null;
  /** The name each unanswered call asked for; only its answer leaves this computer. */
  readonly unanswered = new Map<string, string>();

  constructor(readonly window: MainWindow, readonly environment: RemoteEnvironment) {
    window.on("closed", () => this.endStream());
  }

  /** A new page starts here; what the one before it missed is of no use to it. */
  startPage(): number {
    this.kept = [];
    this.unanswered.clear();
    this.keptBytes = 0;
    this.endStream();
    return this.at;
  }

  push(entry: WithoutPlace<RemoteStreamLine>): void {
    this.at += 1;
    const line = `${encodeRemote({ at: this.at, ...entry })}\n`;
    this.kept.push({ at: this.at, line });
    this.keptBytes += line.length;
    while (this.keptBytes > MAX_KEPT_BYTES && this.kept.length > 1) this.keptBytes -= this.kept.shift()?.line.length ?? 0;
    if (!this.stream) return;
    this.stream.write(line);
    // A page that cannot follow comes back for the rest.
    if (this.stream.writableLength > MAX_KEPT_BYTES) this.endStream();
  }

  /** False when lines after `from` are gone. */
  connect(res: ServerResponse, from: number): boolean {
    const [first] = this.kept;
    if (!Number.isSafeInteger(from) || from > this.at || from < (first ? first.at - 1 : this.at)) return false;
    this.endStream();
    this.stream = res;
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff" });
    res.write("\n");
    for (const { at, line } of this.kept) if (at > from) res.write(line);
    const alive = setInterval(() => res.write("\n"), ALIVE_EVERY_MS);
    res.once("close", () => {
      clearInterval(alive);
      if (this.stream === res) this.stream = null;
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

function readCall(body: Buffer): RemoteCall | null {
  try {
    const call = decodeRemote(body.toString("utf8"));
    return isCall(call) ? call : null;
  } catch {
    return null;
  }
}

export function createRemoteEnvironments({ appearance, openWindow = openRemoteWindow }: {
  readonly appearance: () => AppearanceSettings;
  readonly openWindow?: typeof openRemoteWindow;
}): RemoteEnvironmentIngress["answer"] {
  const screens = new Map<RemoteEnvironment, Promise<OpenScreen>>();
  const byContents = new Map<WebContents, OpenScreen>();
  const layouts = new WeakMap<RemoteEnvironment, MainLayoutSnapshot>();

  const forPage = (screen: OpenScreen, channel: string, value: unknown): unknown => {
    if ((channel === CHANNELS.settings.get || channel === SETTINGS.updated) && isRecord(value) && isRecord(value.llm)) {
      return settingsForRemoteScreen(value as unknown as RendererSettingsSnapshot, layouts.get(screen.environment));
    }
    if (channel === CHANNELS.app.info && isRecord(value)) return { ...value, userDataPath: "" };
    // Names a folder of this computer and the accounts on it.
    if (channel === PERMISSIONS.sandboxCapability && isRecord(value)) return { ...value, homePrivacyError: undefined };
    return value;
  };

  ipcMain.on(CHANNELS.remoteEnvironment.result, ({ sender }, answer: { id: string; value?: unknown; error?: string }) => {
    const screen = byContents.get(sender);
    const channel = screen?.unanswered.get(answer.id);
    if (!screen || channel === undefined) return;
    screen.unanswered.delete(answer.id);
    screen.push(answer.error === undefined
      ? { id: answer.id, value: forPage(screen, channel, answer.value) }
      : { id: answer.id, error: answer.error });
  });
  ipcMain.on(CHANNELS.remoteEnvironment.event, ({ sender }, channel: string, args: readonly unknown[]) => {
    const screen = byContents.get(sender);
    if (screen && REMOTE_EVENTS.includes(channel)) screen.push({ channel, args: args.map((arg) => forPage(screen, channel, arg)) });
  });

  const openScreen = async (environment: RemoteEnvironment): Promise<OpenScreen> => {
    const window = await openWindow(environment.remoteUser);
    const contents = window.webContents;
    const screen = new OpenScreen(window, environment);
    byContents.set(contents, screen);
    window.on("closed", () => {
      byContents.delete(contents);
      screens.delete(environment);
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
    if (!system || Object.keys(system).length !== 1) return false;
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
    if (!REMOTE_CALLS.has(channel)) {
      log.debug({ channel }, "refused from another computer");
      screen.push({ id, error: "only-at-this-computer" });
      return;
    }
    screen.unanswered.set(id, channel);
    screen.window.webContents.send(CHANNELS.remoteEnvironment.call, { id, channel, args } satisfies RemoteCall);
  };

  return async (req: IncomingMessage, res: ServerResponse, { path, session, body }: RemoteEnvironmentRequest): Promise<void> => {
    const { environment } = session;
    const answer = (status: number, content?: object) => {
      res.writeHead(status, { "cache-control": "no-store", ...(content && { "content-type": "application/json" }) }).end(content && JSON.stringify(content));
    };
    if (req.method === "GET") {
      if (path === "") {
        return sendScreenDocument(res, {
          pageToken: session.pageToken, platform: process.platform, endedText: t("remoteEnvironment.ended"),
          initialAppearance: { ok: true, appearance: appearance(), glass: "unsupported" },
        });
      }
      if (!await sendScreenFile(req, res, path)) answer(404);
      return;
    }
    if (path === "start") return answer(200, { at: (await screenOf(environment)).startPage() });
    const screen = await screens.get(environment);
    // The window of this page is gone: it has to load again.
    if (!screen || screen.window.isDestroyed()) return answer(409);
    if (path === "events") {
      if (!screen.connect(res, Number(body.toString("utf8")))) answer(409);
      return;
    }
    if (path !== "call") return answer(404);
    const asked = readCall(body);
    if (!asked) return answer(400);
    call(screen, asked);
    answer(202);
  };
}
