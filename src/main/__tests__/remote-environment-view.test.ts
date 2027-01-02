import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ windows: [] as unknown[], cleared: vi.fn(async () => undefined), fromPartition: vi.fn(), asking: vi.fn(), fetch: vi.fn(async () => undefined) }));

const app = new EventEmitter();
vi.mock("electron", () => ({
  get app() { return app; },
  session: { fromPartition: electron.fromPartition },
  get BrowserWindow() { return ViewWindow; },
  get WebContentsView() { return PageView; },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), off: vi.fn() },
}));

import { proxySettingFake } from "../../__tests__/support/password-proxy.js";
import { desktopProxy } from "../../boot/desktop-proxy-sessions.js";
import { securitySettingsGestures } from "../../ipc/security-settings-gesture.js";
import { createRemoteEnvironmentViews } from "../remote-environment-view.js";

let loads: (url: string) => Promise<void>;

class PageView {
  webContents = Object.assign(new EventEmitter(), {
    id: 7,    setWindowOpenHandler: vi.fn(), loadURL: vi.fn((url: string) => loads(url)), focus: vi.fn(), isDestroyed: (): boolean => false, close: vi.fn(),
  });
  readonly setBounds = vi.fn();
  constructor(readonly options: { webPreferences: Record<string, unknown> }) {}
}

class ViewWindow extends EventEmitter {
  readonly webContents = new EventEmitter();
  readonly children: PageView[] = [];
  readonly contentView = { addChildView: (view: PageView) => { this.children.push(view); } };
  readonly show = vi.fn();
  readonly setTitleBarOverlay = vi.fn();
  readonly loadURL = vi.fn(async (_url: string) => undefined);
  private gone = false;
  constructor(readonly options: { title: string; webPreferences: Record<string, unknown> }) {
    super();
    electron.windows.push(this);
  }
  get page() { return this.children[0] as PageView; }
  getContentBounds() { return { x: 0, y: 0, width: 620, height: 800 }; }
  isDestroyed() { return this.gone; }
  destroy() {
    this.gone = true;
    this.emit("closed");
  }
}

const shown = () => electron.windows as ViewWindow[];
const URL_THERE = "https://office.example.ts.net/environment/enter?ticket=t";

beforeEach(() => {
  electron.windows.length = 0;
  loads = async () => undefined;
  electron.cleared.mockClear();
  electron.fetch.mockClear();
  electron.fromPartition.mockReturnValue({ setProxy: vi.fn(async () => undefined), fetch: electron.fetch, webRequest: { onBeforeRequest: electron.asking }, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), clearStorageData: electron.cleared });
});

describe("the window that shows an opened computer", () => {
  const views = () => createRemoteEnvironmentViews({ open: async () => ({ ok: true, name: "office", url: URL_THERE }) });

  it("shows no window when the connection ended while the computer was still answering", async () => {
    const answers: Array<() => void> = [];
    const opened = createRemoteEnvironmentViews({ open: () => new Promise((resolve) => { answers.push(() => resolve({ ok: true, name: "office", url: URL_THERE })); }) });
    const [first, second] = [opened.open("p1"), opened.open("p2")];
    opened.keep(["p2"]);
    for (const answer of answers) answer();
    await expect(first).resolves.toEqual({ ok: false, error: "not-paired" });
    await expect(second).resolves.toEqual({ ok: true });
    expect(shown()).toHaveLength(1);
  });

  it("stays on that computer's screen", async () => {
    await expect(views().open("p1")).resolves.toEqual({ ok: true });
    const kept = (url: string) => {
      const event = { preventDefault: vi.fn() };
      shown()[0]?.page.webContents.emit("will-navigate", event, url);
      return event.preventDefault.mock.calls.length === 0;
    };
    expect(kept("https://office.example.ts.net/environment/")).toBe(true);
    expect(["https://office.example.ts.net/tailnet/v4/", "https://elsewhere.example.test/environment/", "file:///etc/hosts", "no address"].map(kept))
      .toEqual([false, false, false, false]);
  });

  // Whoever could type into it would run commands on the other computer without a card.
  it("has no preload and hosts nothing that this app could act through", async () => {
    await views().open("p1");
    const { session: _own, ...preferences } = (shown()[0] as ViewWindow).page.options.webPreferences;
    expect(preferences).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false });
  });

  it("takes no guest but a rendered page", async () => {
    await views().open("p1");
    const event = { preventDefault: vi.fn() };
    shown()[0]?.page.webContents.emit("will-attach-webview", event, {}, { partition: "persist:ave-side-browser", src: "https://example.com/" });
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("vouches once for a real press here, and never for what the screen says of itself", async () => {
    await views().open("p1");
    const contents = shown()[0]?.page.webContents as EventEmitter & { id: number };
    securitySettingsGestures.observe(contents as never);
    const ask = async (webContentsId: number | undefined = contents.id) => {
      const answer = vi.fn();
      electron.asking.mock.lastCall?.[1]({ url: "https://office.example.ts.net/environment/pressed?call=one", webContentsId }, answer);
      await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce());
      return answer.mock.lastCall?.[0].cancel;
    };
    expect(await ask()).toBe(true);
    expect(electron.fetch).not.toHaveBeenCalled();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    expect(await ask()).toBe(true);
    expect(await ask()).toBe(true);
    expect(electron.fetch).toHaveBeenCalledExactlyOnceWith("https://office.example.ts.net/environment/pressed",
      { method: "POST", headers: { "sec-ave-press": "1" }, body: "one" });
    // This process's own request, which has no page.
    electron.asking.mock.lastCall?.[1]({ url: "https://office.example.ts.net/environment/pressed" }, (reply: { cancel: boolean }) => { expect(reply.cancel).toBe(false); });
    contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
    contents.emit("blur");
    expect(await ask()).toBe(true);
    expect(electron.fetch).toHaveBeenCalledOnce();
  });

  it("lets the other computer's screen neither paste into a page nor press keys in it", async () => {
    await views().open("p1");
    const native = { paste: vi.fn(), pasteAndMatchStyle: vi.fn(), sendInputEvent: vi.fn(), insertCSS: vi.fn() };
    const guest = { ...native };
    shown()[0]?.page.webContents.emit("did-attach-webview", {}, guest);
    for (const call of Object.values(guest)) call();
    expect(native.paste).not.toHaveBeenCalled();
    expect(native.pasteAndMatchStyle).not.toHaveBeenCalled();
    expect(native.sendInputEvent).not.toHaveBeenCalled();
    expect(native.insertCSS).toHaveBeenCalledOnce();
  });

  it("names the computer above its page, in the title and while the page does not load", async () => {
    let answer = () => {};
    loads = () => new Promise((resolve) => { answer = resolve; });
    const opening = createRemoteEnvironmentViews({ open: async () => ({ ok: true, name: "<office>", url: URL_THERE }) }).open("p1");
    await vi.waitFor(() => expect(shown()).toHaveLength(1));
    const [window] = shown() as [ViewWindow];
    expect(window.options.title).toBe("<office>");
    expect(decodeURIComponent(window.loadURL.mock.lastCall?.[0] ?? "")).toContain("<strong>&lt;office&gt;</strong>");
    expect(window.options.webPreferences).toMatchObject({ javascript: false, sandbox: true });
    expect(window.page.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 36, width: 620, height: 764 });
    await vi.waitFor(() => expect(window.page.webContents.loadURL).toHaveBeenCalled());
    answer();
    await expect(opening).resolves.toEqual({ ok: true });
    window.destroy();
    expect(window.page.webContents.close).toHaveBeenCalled();
  });

  it("closes when its page closes itself, which leaves the view without webContents", async () => {
    await views().open("p1");
    const [window] = shown() as [ViewWindow];
    const contents = window.page.webContents;
    contents.isDestroyed = () => true;
    Object.assign(window.page, { webContents: undefined });
    contents.emit("destroyed");
    expect(window.isDestroyed()).toBe(true);
    expect(contents.close).not.toHaveBeenCalled();
  });

  it("lets only that computer's own page write to the clipboard, and nothing else", async () => {
    await views().open("p1");
    const own = electron.fromPartition.mock.results.at(-1)?.value as Record<"setPermissionRequestHandler" | "setPermissionCheckHandler", ReturnType<typeof vi.fn>>;
    const allowed = (permission: string, from = "https://office.example.ts.net/", isMainFrame = true) => {
      const answer = vi.fn();
      own.setPermissionRequestHandler.mock.lastCall?.[0](null, permission, answer, { requestingUrl: from, isMainFrame });
      return [answer.mock.lastCall?.[0], own.setPermissionCheckHandler.mock.lastCall?.[0](null, permission, from, { isMainFrame })];
    };
    expect(allowed("clipboard-sanitized-write")).toEqual([true, true]);
    expect(allowed("clipboard-sanitized-write", "https://elsewhere.example.test/")).toEqual([false, false]);
    expect(allowed("clipboard-sanitized-write", "https://office.example.ts.net/", false)).toEqual([false, false]);
    for (const permission of ["clipboard-read", "media", "notifications", "geolocation"]) expect(allowed(permission)).toEqual([false, false]);
  });

  it("goes to that computer without a proxy, and nowhere else", async () => {
    let direct = false;
    loads = async () => { expect(direct).toBe(true); };
    const onBeforeRequest = vi.fn();
    electron.fromPartition.mockReturnValue({
      ...electron.fromPartition(), webRequest: { onBeforeRequest }, setProxy: async ({ mode }: { mode: string }) => { direct = mode === "direct"; },
    });
    await expect(views().open("p1")).resolves.toEqual({ ok: true });
    const cancelled = (url: string) => {
      const answer = vi.fn();
      onBeforeRequest.mock.lastCall?.[1]({ url }, answer);
      return answer.mock.lastCall?.[0].cancel;
    };
    expect(cancelled("https://office.example.ts.net/environment/events")).toBe(false);
    expect(["https://elsewhere.example.test/x.png", "http://office.example.ts.net/", "wss://elsewhere.example.test/"].map(cancelled)).toEqual([true, true, true]);
  });

  it("stays direct when the proxy setting changes while it is open, and the other sessions follow", async () => {
    const electronSession = () => ({
      setSpellCheckerLanguages: vi.fn(), setProxy: vi.fn(async (_config: Electron.ProxyConfig) => undefined),
      closeAllConnections: vi.fn(async () => undefined), clearAuthCache: vi.fn(async () => undefined),
    });
    const proxy = desktopProxy();
    const [main, other, own] = [electronSession(), electronSession(), { ...electron.fromPartition(), ...electronSession() }];
    vi.spyOn(proxy as unknown as { defaultSession: () => unknown }, "defaultSession").mockReturnValue(main);
    const setting = proxySettingFake(3128);
    await proxy.follow(setting, () => undefined);
    app.emit("session-created", other);
    electron.fromPartition.mockImplementation(() => { app.emit("session-created", own); return own; });
    await expect(views().open("p1")).resolves.toEqual({ ok: true });
    expect(own.setProxy).toHaveBeenLastCalledWith({ mode: "direct" });
    own.setProxy.mockClear();
    setting.state.setting.mode = "system";
    setting.changed();
    await vi.waitFor(() => expect(other.setProxy).toHaveBeenLastCalledWith({ mode: "system" }));
    expect(own.setProxy).not.toHaveBeenCalled();
  });

  it("keeps its store in memory and opens the same window again", async () => {
    const open = views();
    await open.open("p1");
    await open.open("p1");
    expect(shown()).toHaveLength(1);
    expect(electron.fromPartition.mock.lastCall?.[0]).not.toContain("persist:");
  });

  it("closes and clears its store once the computer is no longer paired", async () => {
    const open = views();
    await open.open("p1");
    open.keep(["p1"]);
    expect(shown()[0]?.isDestroyed()).toBe(false);
    open.keep([]);
    expect(shown()[0]?.isDestroyed()).toBe(true);
    expect(electron.cleared).toHaveBeenCalledOnce();
  });

  it("leaves no window behind when the computer does not answer", async () => {
    loads = async () => { throw new Error("ERR_CONNECTION_REFUSED"); };
    await expect(views().open("p1")).resolves.toEqual({ ok: false, error: "no-answer" });
    expect(shown()[0]?.isDestroyed()).toBe(true);
  });
});
