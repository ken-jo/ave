import { assertNativeBrowserState, clearNativeBrowserStorage } from "../native-browser-state.js";
import { isDeepStrictEqual } from "node:util";
import { openFeatureNamespace } from "../../../../src/main/storage/feature-namespace.js";
import { BrowserWorkspaceStore } from "../../../../src/main/browser/browser-workspace-store.js";
import { configureE2eWindowPolicy } from "../../../../src/main/e2e-window-policy.js";
import { app, BrowserWindow, nativeImage, type WebContents, type WebPreferences } from "electron";
import { createServer } from "node:http";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { getMainWindows, registerMainWindow, unregisterMainWindow } from "../../../../src/main/app-state.js";
import { browserTabRegistry, type BrowserTabOpOutcome } from "../../../../src/main/browser/browser-tab-registry.js";
import { trackBrowserGuest } from "../../../../src/main/browser/browser-guest-tracking.js";
import { disposeBrowserWorkspaceService, getBrowserWorkspaceService, refreshBrowserPopupControl } from "../../../../src/main/browser/browser-workspace-desktop.js";
import { attachSideBrowserWebview, configureSideBrowserWebviewAttach, installSideBrowserPartitionPolicy } from "../../../../src/main/side-browser-webview.js";
import { AVE_SIDE_BROWSER_PARTITION } from "../../../../src/shared/side-browser.js";
import type { BrowserPreview } from "../../../../src/shared/browser-workspace.js";

const runtime = process.env.AVE_WORKSPACE_FIXTURE_RUNTIME;
const aveHome = process.env.AVE_HOME;
if (!runtime || !aveHome) throw new Error("Isolated workspace fixture paths are required");
const workspacePath = join(aveHome, "browser-workspace", "workspace.json");
app.setPath("userData", join(runtime, "profile"));
const rendererTabId = "workspace-native-page";
const actor = { sessionId: "workspace-native-conversation" };
let owner: BrowserWindow;
let guest: WebContents;
let mainHandle = "";
let requestId = "";
const nativeEvents: Record<string, unknown>[] = [];
const WORKSPACE_BASELINE = Object.freeze({ bookmarks: [], history: [], sitePermissions: [] });

function fatal(error: unknown): void {
  console.error("[workspace-native:fatal]", error instanceof Error ? error.stack : error);
  console.error("[workspace-native:events]", JSON.stringify(nativeEvents));
  app.exit(1);
}
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

export interface WorkspaceNativeState {
  readonly mainHandle: string;
  readonly ownerWindowId: number;
  readonly mainVisible: boolean;
  readonly nativeEvents: readonly Record<string, unknown>[];
  readonly popup: null | {
    readonly handle: string; readonly kind: string; readonly openerTabId: string | null; readonly windowId: number;
    readonly mode: string; readonly generation: number; readonly title: string; readonly nativeTitle: string;
    readonly nativeWindowId: number; readonly windowFocused: boolean; readonly guestFocused: boolean;
    readonly sameSession: boolean; readonly sandbox: boolean; readonly contextIsolation: boolean; readonly nodeIntegration: boolean;
  };
}
export interface WorkspaceNativeFixture {
  readonly ready: true;
  read(): WorkspaceNativeState;
  openPopup(): Promise<void>;
  closePopup(): Promise<BrowserTabOpOutcome>;
  selectPopup(): Promise<unknown>;
  holdPopup(): WorkspaceNativeState;
  resumePopup(): boolean;
  find(forward: boolean, findNext: boolean): Promise<{ matches: number; activeMatchOrdinal: number }>;
  preview(): Promise<{ preview: BrowserPreview; bytes: number; decodedWidth: number; decodedHeight: number; focusPreserved: boolean }>;
  hiddenPreviewRace(): Promise<{ secondError: string; firstError: string; hiddenError: string; hidden: boolean }>;
  savePermissionRules(): Promise<void>;
  permissionState(): Promise<{ disk: unknown; live: Awaited<ReturnType<BrowserWorkspaceStore["snapshot"]>>; reloaded: Awaited<ReturnType<BrowserWorkspaceStore["snapshot"]>> }>;
  resetWithPendingPermissionWrites(): Promise<{ pendingBeforeReset: number }>;
  reset(): Promise<void>;
  assertClean(): Promise<void>;
  close(): Promise<void>;
}

const server = createServer((request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (request.url === "/host") {
    response.end(`<!doctype html><meta charset="utf-8"><title>Browser workspace fixture</title>
      <style>body{margin:0;background:#e9eef2;font:16px sans-serif}header{padding:20px}webview{position:absolute;left:70px;top:70px;width:760px;height:530px;border:2px solid #315}</style>
      <header>Trusted workspace fixture</header><webview src="about:blank" partition="${AVE_SIDE_BROWSER_PARTITION}" allowpopups></webview>`);
  } else if (request.url === "/popup") {
    response.end('<!doctype html><meta charset="utf-8"><title>Workspace popup</title><style>body{font:22px sans-serif;background:#e2f6eb;padding:28px}button{padding:24px}</style><h1>Native popup</h1><button id="human">Human action</button>');
  } else {
    response.end('<!doctype html><meta charset="utf-8"><title>Workspace page</title><style>body{font:24px sans-serif;background:#e6f0ff;padding:30px}p{margin:30px 0}a{display:block;padding:20px;background:#d7e8cc}section{height:150px;background:linear-gradient(90deg,#3f76ab,#da7b52)}</style><a id="popup" href="/popup" target="_blank">Open native popup</a><p>workspace-needle</p><section>Actual native capture scene</section><p>workspace-needle</p>');
  }
});

function popupRecord() {
  const view = browserTabRegistry.controlState(owner.id).tabs.find((tab) => tab.kind === "popup");
  const record = view && browserTabRegistry.liveTabInWindow(view.tabId, owner.id);
  if (!record?.guest) throw new Error("Native popup is not registered");
  return record;
}

function nativeWebPreferences(contents: WebContents): Readonly<WebPreferences> {
  const native = contents as WebContents & { getLastWebPreferences?(): Readonly<WebPreferences> };
  if (typeof native.getLastWebPreferences !== "function") throw new Error("Native popup preferences are unavailable");
  return native.getLastWebPreferences();
}

function read(): WorkspaceNativeState {
  const view = browserTabRegistry.controlState(owner.id).tabs.find((tab) => tab.kind === "popup");
  const record = view && browserTabRegistry.liveTabInWindow(view.tabId, owner.id);
  const window = record?.guest && BrowserWindow.fromWebContents(record.guest);
  const preferences = record?.guest && nativeWebPreferences(record.guest);
  return {
    mainHandle, ownerWindowId: owner.id, mainVisible: owner.isVisible(), nativeEvents: nativeEvents.slice(-20),
    popup: record?.guest && window ? {
      handle: record.handle, kind: record.targetKind, openerTabId: record.openerTabId, windowId: record.windowId,
      mode: record.controlMode, generation: record.controlGeneration, title: record.guest.getTitle(), nativeTitle: window.getTitle(),
      nativeWindowId: window.id, windowFocused: window.isFocused(), guestFocused: record.guest.isFocused(),
      sameSession: record.guest.session === guest.session, sandbox: preferences?.sandbox === true,
      contextIsolation: preferences?.contextIsolation === true, nodeIntegration: preferences?.nodeIntegration === true,
    } : null,
  };
}

function target() {
  const record = browserTabRegistry.liveRendererTab(owner.id, rendererTabId);
  if (!record?.guest) throw new Error("Workspace page is not registered");
  return { tabId: rendererTabId, documentGeneration: record.documentId };
}

async function find(forward: boolean, findNext: boolean): Promise<{ matches: number; activeMatchOrdinal: number }> {
  return new Promise((resolve, reject) => {
    let expectedRequest = -1;
    const cleanup = () => { clearTimeout(timer); guest.removeListener("found-in-page", found); };
    const found = (_event: unknown, result: { requestId: number; matches: number; activeMatchOrdinal: number; finalUpdate: boolean }) => {
      if (result.requestId !== expectedRequest || !result.finalUpdate) return;
      cleanup();
      resolve({ matches: result.matches, activeMatchOrdinal: result.activeMatchOrdinal });
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Native find receipt timed out")); }, 5_000);
    guest.on("found-in-page", found);
    try { expectedRequest = getBrowserWorkspaceService().find(owner.id, { ...target(), text: "workspace-needle", forward, findNext }).requestId; }
    catch (error) { cleanup(); reject(error); }
  });
}

async function preview() {
  const before = BrowserWindow.getFocusedWindow()?.id ?? null;
  let image: BrowserPreview;
  try { image = await getBrowserWorkspaceService().preview(owner.id, target()); }
  catch (error) {
    try {
      console.error("[workspace-native:preview]", error, {
        guestId: guest.id, throttled: guest.getBackgroundThrottling(),
        ownerVisible: owner.isVisible(), ownerFocused: owner.isFocused(), popup: read().popup,
      });
    } catch (diagnosticError) { console.warn("Native preview diagnostics unavailable", diagnosticError); }
    throw error;
  }
  const decoded = nativeImage.createFromDataURL(image.dataUrl);
  const size = decoded.getSize();
  return {
    preview: image, bytes: Buffer.from(image.dataUrl.split(",")[1]!, "base64").byteLength,
    decodedWidth: size.width, decodedHeight: size.height,
    focusPreserved: before === (BrowserWindow.getFocusedWindow()?.id ?? null),
  };
}

function errorCode(error: unknown): string { return error instanceof Error ? error.message : String(error); }

async function hiddenPreviewRace() {
  const service = getBrowserWorkspaceService();
  // The first real native capture yields; the second request sees its owner
  // before any cached image exists, and hide invalidates that in-flight image.
  const first = service.preview(owner.id, target()).then(() => "unexpected-success", errorCode);
  const second = service.preview(owner.id, target()).then(() => "unexpected-success", errorCode);
  owner.hide();
  const secondError = await second;
  const firstError = await first;
  const hiddenError = await service.preview(owner.id, target()).then(() => "unexpected-success", errorCode);
  return { secondError, firstError, hiddenError, hidden: !owner.isVisible() };
}

async function savePermissionRules(): Promise<void> {
  const service = getBrowserWorkspaceService();
  const origin = new URL(guest.getURL()).origin;
  await Promise.all([
    service.setSitePermission(owner.id, { ...target(), origin, permission: "camera", decision: "allow" }),
    service.setSitePermission(owner.id, { ...target(), origin, permission: "microphone", decision: "block" }),
  ]);
}

async function permissionState() {
  return {
    live: await getBrowserWorkspaceService().store.snapshot(),
    disk: JSON.parse(await fs.readFile(workspacePath, "utf8")) as unknown,
    reloaded: await new BrowserWorkspaceStore().snapshot(),
  };
}

async function resetWithPendingPermissionWrites(): Promise<{ pendingBeforeReset: number }> {
  const service = getBrowserWorkspaceService();
  const origin = new URL(guest.getURL()).origin;
  let settled = 0;
  const writes = [
    service.setSitePermission(owner.id, { ...target(), origin, permission: "camera", decision: "block" }),
    service.setSitePermission(owner.id, { ...target(), origin, permission: "microphone", decision: "allow" }),
  ].map((write) => write.finally(() => { settled++; }));
  // Admit both requests to the serialized tail and begin the first real filesystem write.
  await Promise.resolve();
  await Promise.resolve();
  const pendingBeforeReset = writes.length - settled;
  await reset();
  await Promise.all(writes);
  return { pendingBeforeReset };
}

const foreground = process.env.AVE_NATIVE_FIXTURE_MODE === "foreground";
configureE2eWindowPolicy();
// Window replacement between tests keeps this worker-owned process alive.
app.on("window-all-closed", () => {});

let origin = "";

async function reset(): Promise<void> {
  if (guest && !guest.isDestroyed()) guest.setZoomFactor(1);
  const previousWorkspace = getBrowserWorkspaceService();
  disposeBrowserWorkspaceService();
  for (const window of BrowserWindow.getAllWindows()) {
    browserTabRegistry.releaseWindow(window.id);
    if (!window.isDestroyed()) window.destroy();
  }
  await previousWorkspace.store.snapshot();
  await openFeatureNamespace("browser-workspace", undefined, { role: "ordinary" }).writeJson("workspace.json", { version: 2, ...WORKSPACE_BASELINE });
  await clearNativeBrowserStorage(AVE_SIDE_BROWSER_PARTITION);
  nativeEvents.length = 0;
  requestId = "";
  mainHandle = "";
  owner = new BrowserWindow({ width: 940, height: 740, x: 40, y: 40, show: false,
    webPreferences: { webviewTag: true, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  if (foreground) owner.show();
  else owner.showInactive();
  registerMainWindow(owner, "primary");
  const windowId = owner.id;
  const registeredOwner = owner;
  owner.once("closed", () => { browserTabRegistry.releaseWindow(windowId); unregisterMainWindow(registeredOwner); });
  owner.webContents.on("will-attach-webview", (event, preferences, params) => {
    if (configureSideBrowserWebviewAttach({ event, webPreferences: preferences as unknown as Record<string, unknown>, params }) !== "accepted") event.preventDefault();
  });
  let finishAttach!: () => void;
  const attached = new Promise<void>((resolve) => { finishAttach = resolve; });
  owner.webContents.once("did-attach-webview", (_event, contents) => {
    guest = contents;
    guest.setZoomFactor(1);
    guest.prependListener("did-create-window", (child: BrowserWindow) => {
      const childWindowId = child.id;
      const childGuestId = child.webContents.id;
      nativeEvents.push({ type: "native-child-created", ownerWindowId: owner.id, openerGuestId: guest.id, childWindowId, childGuestId, sameSession: child.webContents.session === guest.session });
      child.on("close", () => nativeEvents.push({ type: "native-child-close", childWindowId, childGuestId }));
      child.once("closed", () => nativeEvents.push({ type: "native-child-closed", childWindowId, childGuestId }));
      child.webContents.once("destroyed", () => nativeEvents.push({ type: "native-child-guest-destroyed", childWindowId, childGuestId }));
    });
    guest.on("input-event", (_event, input) => { if (input.type === "mouseDown" || input.type === "mouseUp") nativeEvents.push({ ...input }); });
    attachSideBrowserWebview(guest, owner);
    trackBrowserGuest(guest, owner.id);
    const bind = () => {
      const result = browserTabRegistry.bindTab(owner.id, { tabId: rendererTabId, webContentsId: guest.id, requestId });
      if (!result.ok) throw new Error(`Workspace fixture bind failed: ${result.error}`);
      finishAttach();
    };
    if (guest.getURL() === "about:blank" && !guest.isLoading()) bind(); else guest.once("did-finish-load", bind);
  });
  browserTabRegistry.setRendererLink({
    sendTabOp: (_windowId, request) => { if (request.op !== "new") return false; requestId = request.requestId; return true; },
    sendControl: refreshBrowserPopupControl,
    isWindowVisible: (id) => id === owner.id && owner.isVisible() && !owner.isMinimized(),
  });
  const opened = browserTabRegistry.requestTabOp(owner.id, { op: "new", url: `${origin}/page`, actor, active: true });
  await owner.loadURL(`${origin}/host`);
  await attached;
  const outcome = await opened;
  if (!outcome.ok) throw new Error(`Workspace fixture open failed: ${outcome.error}`);
  mainHandle = outcome.tabId;
  await guest.loadURL(`${origin}/page`);
  await getBrowserWorkspaceService().store.clearHistory();
  browserTabRegistry.setActiveSurface(owner.id, { kind: "browser", tabId: rendererTabId });
  guest.setZoomFactor(1);
  owner.webContents.setZoomFactor(1);
  if (foreground) { app.focus({ steal: true }); owner.focus(); }
}

async function assertClean(): Promise<void> {
  await assertNativeBrowserState(owner, guest, rendererTabId);
  const state = await permissionState();
  const expected = { ...WORKSPACE_BASELINE, storageStatus: "ready" };
  if (!isDeepStrictEqual(state.disk, { version: 2, ...WORKSPACE_BASELINE })
    || !isDeepStrictEqual(state.live, expected) || !isDeepStrictEqual(state.reloaded, expected)) {
    throw new Error("Native fixture retained dirty persisted workspace state");
  }
}

void app.whenReady().then(async () => {
  await fs.mkdir(runtime, { recursive: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Workspace fixture server did not start");
  origin = `http://127.0.0.1:${address.port}`;
  // The checkout's resources folder: the fixture runs from the repository root, as the app does in development.
  installSideBrowserPartitionPolicy(resolve("resources"));
  await reset();
  const fixture: WorkspaceNativeFixture = {
    ready: true, read, find, preview, hiddenPreviewRace, savePermissionRules, permissionState, resetWithPendingPermissionWrites, reset, assertClean,
    openPopup: () => guest.executeJavaScript('document.getElementById("popup").click()', true),
    closePopup: () => {
      if (owner.isDestroyed() || !getMainWindows().includes(owner)) throw new Error("Popup owner is not a registered main window");
      const popup = popupRecord();
      if (popup.windowId !== owner.id || popup.guest === null || BrowserWindow.fromWebContents(popup.guest)?.getParentWindow() !== owner) {
        throw new Error("Native popup does not belong to this owner");
      }
      nativeEvents.push({ type: "native-close-request", ownerWindowId: owner.id, mainGuestId: guest.id, popupHandle: popup.handle, popupGuestId: popup.guest.id });
      return browserTabRegistry.requestTabOp(owner.id, { op: "close", tabId: popup.handle }).then((result) => {
        nativeEvents.push({ type: "native-close-completed", ...result });
        return result;
      });
    },
    selectPopup: () => browserTabRegistry.requestTabOp(owner.id, { op: "select", tabId: popupRecord().handle }),
    holdPopup: () => { browserTabRegistry.acquireControl(popupRecord(), actor); return read(); },
    resumePopup: () => browserTabRegistry.resumePopup(owner.id, popupRecord().handle),
    close: async () => {
      const workspace = getBrowserWorkspaceService();
      disposeBrowserWorkspaceService();
      await workspace.store.snapshot();
      if (!owner.isDestroyed()) owner.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  (globalThis as unknown as { workspaceNativeFixture: WorkspaceNativeFixture }).workspaceNativeFixture = fixture;
}).catch((error) => { console.error(error); app.exit(1); });
