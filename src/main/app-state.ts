import { requireServiceShutdown } from "./service-shutdown.js";
import type { RemoteEnvironment } from "./remote-environment-admission.js";
import { remoteControllerAuthorityFor } from "./remote-controller-authority.js";
import type { MainWindow } from "./main-window-host.js";
// Shared runtime accessors return live values, never snapshots.
import type { Tray, WebContents } from "electron";
import { attachApprovalSurface, surfaceForContents } from "./approval-surfaces.js";
import type { AppServices } from "../boot.js";
import { registeredSurface, updateApprovalSurface } from "../permissions/approval-surface-registry.js";
import { bootInstallNoticeIsEmpty, type BootInstallNoticeView, type GitMarketplaceDeepLink } from "../shared/git-marketplace.js";

// Broadcast only to live main windows, never all windows, which includes remote-content viewers.
// Target the last-focused window for point sends; primary closure never re-roles existing secondary windows.
export type MainWindowRole = "primary" | "secondary";

// Capture native identities while the window is live; closed handlers cannot read them.
interface MainWindowRegistration {
  id: number;
  contents: WebContents;
  onDestroyed: () => void;
  attachment: ReturnType<typeof attachApprovalSurface>;
  /** Set for the window without a picture that works for a paired computer: whoever calls through it is its remote user. */
  environment?: RemoteEnvironment;
}

const mainWindows = new Map<MainWindow, MainWindowRegistration>();
let focusedMainWindowId: number | null = null;
let primaryMainWindowId: number | null = null;
// Main window ids, least to most recently focused (opening counts as focus).
const focusHistory: number[] = [];

function recordFocus({ id, attachment }: MainWindowRegistration): void {
  const index = focusHistory.indexOf(id);
  if (index >= 0) focusHistory.splice(index, 1);
  focusHistory.push(id);
  focusedMainWindowId = id;
  updateApprovalSurface({
    kind: "surface/focused",
    surface: attachment.surface,
  });
  getServices()?.askUserQuestionGate?.refreshRecipients();
}

function liveMainWindows(): MainWindow[] {
  return [...mainWindows.keys()].filter((win) => !win.isDestroyed());
}

/** The windows on this computer's screen. */
export function getMainWindows(): MainWindow[] {
  return liveMainWindows().filter((win) => mainWindows.get(win)?.environment === undefined);
}

/** With the windows of paired computers: whoever shows app state hears of its changes. */
export function getMainAndRemoteWindows(): MainWindow[] {
  return liveMainWindows();
}

export function getMainWindow(): MainWindow | null {
  const live = getMainWindows();
  return live.find((win) => win.id === focusedMainWindowId) ?? live.at(-1) ?? null;
}

export function getPrimaryMainWindow(): MainWindow | null {
  return liveMainWindows().find((win) => win.id === primaryMainWindowId) ?? null;
}

// The role the next opened main window gets.
export function nextMainWindowRole(): MainWindowRole {
  return getPrimaryMainWindow() === null ? "primary" : "secondary";
}

export function registerMainWindow(win: MainWindow, role: MainWindowRole): void {
  if (mainWindows.has(win)) throw new Error("main-window-already-registered");
  const id = win.id;
  const contents = win.webContents;
  if (role === "primary") {
    if (getPrimaryMainWindow() !== null) throw new Error("main-window-primary-already-claimed");
    primaryMainWindowId = id;
  }
  const onDestroyed = (): void => unregisterMainWindow(win);
  const entry = { id, contents, onDestroyed, attachment: attachApprovalSurface(contents, id) };
  mainWindows.set(win, entry);
  // Publish the successor before any per-request destruction listener hands off cards.
  contents.once?.("destroyed", onDestroyed);
  recordFocus(entry);
}

/** Never primary and never the window in use. */
export function registerRemoteWindow(win: MainWindow, environment: RemoteEnvironment): void {
  if (mainWindows.has(win)) throw new Error("main-window-already-registered");
  const id = win.id;
  const contents = win.webContents;
  const onDestroyed = (): void => unregisterMainWindow(win);
  mainWindows.set(win, { id, contents, onDestroyed, attachment: attachApprovalSurface(contents, id, { connection: remoteControllerAuthorityFor(environment.remoteUser) }), environment });
  contents.once?.("destroyed", onDestroyed);
}

/** The paired computer that works through this renderer; undefined for the person at this one. */
export function remoteEnvironmentOf(contents: unknown): RemoteEnvironment | undefined {
  return [...mainWindows.values()].find((entry) => entry.contents === contents)?.environment;
}

export function unregisterMainWindow(win: MainWindow): void {
  const entry = mainWindows.get(win);
  if (!entry) return;
  const { id, contents, onDestroyed, attachment } = entry;
  contents.off?.("destroyed", onDestroyed);
  mainWindows.delete(win);
  const historyIndex = focusHistory.indexOf(id);
  if (historyIndex >= 0) focusHistory.splice(historyIndex, 1);
  if (focusedMainWindowId === id) {
    // Back to the window the user was in before this one.
    const liveIds = new Set(getMainWindows().map((live) => live.id));
    focusedMainWindowId = [...focusHistory].reverse().find((id) => liveIds.has(id)) ?? null;
  }
  if (primaryMainWindowId === id) primaryMainWindowId = null;
  // Publish the successor before releasing the old owner so parked cards can hand off atomically.
  updateApprovalSurface({ kind: "surface/focused", surface: surfaceForContents(getMainWindow()?.webContents) });
  getServices()?.askUserQuestionGate?.refreshRecipients();
  attachment.detach();
}

export function markMainWindowFocused(win: MainWindow): void {
  const entry = mainWindows.get(win);
  if (entry && entry.environment === undefined && !win.isDestroyed()) recordFocus(entry);
}

// The live main window whose renderer is `contents`, or null.
export function mainWindowForContents(contents: unknown): MainWindow | null {
  return liveMainWindows().find((win) => win.webContents === contents) ?? null;
}

// Whether `contents` is the renderer of a secondary main window. Chat groups from such a renderer are scoped to that window; every other sender (the
// primary window, auxiliary host surfaces) keeps the global ids.
export function isSecondaryMainWindowContents(contents: unknown): boolean {
  return liveMainWindows().some((win) => win.id !== primaryMainWindowId && win.webContents === contents);
}

// Which renderer shows a conversation. Installed by the chat IPC domain, which owns the chat groups; it answers the renderer whose tile holds
// `sessionId`, or null when no tile holds it.
type SessionContentsLookup = (sessionId: string) => WebContents | null;
type ConversationsIn = (contents: WebContents) => { readonly begun: boolean; readonly running: boolean };
let conversationsIn: ConversationsIn | null = null;
export function setConversationsIn(value: ConversationsIn | null): void {
  conversationsIn = value;
}
/** Whether a window still shows a conversation that has begun. */
export function hasConversations(contents: WebContents): boolean {
  return conversationsIn?.(contents).begun ?? false;
}
/** Whether a turn runs in a conversation of a window. */
export function hasRunningConversation(contents: WebContents): boolean {
  return conversationsIn?.(contents).running ?? false;
}
let sessionContentsLookup: SessionContentsLookup | null = null;
export function setSessionContentsLookup(value: SessionContentsLookup | null): void {
  sessionContentsLookup = value;
  getServices()?.askUserQuestionGate?.refreshRecipients();
}

// How a connected schedule's turn entered its chat. Installed by the chat IPC domain, which owns the chat groups: "not-open" when no chat
// tile holds the chat, "busy" when its tile is running or holding a turn, and "ran" after the turn finished there. Host-only: the routine
// wiring is the one caller, and nothing a model or tool sends reaches it.
interface RoutineChatWakeTurn {
  input: string; displayText: string; scope: import("../shared/routines-types.js").RoutineScope;
  /** Runs the turn without the chat's own answers, for a chat that no window shows. */
  withheld: <T>(run: () => Promise<T>) => Promise<T>;
}
export type RoutineChatWakeResult = { status: "not-open" } | { status: "busy" } | { status: "ran" } | { status: "failed"; reason: string };
type RoutineChatWaker = (sessionId: string, turn: RoutineChatWakeTurn) => Promise<RoutineChatWakeResult>;
let routineChatWaker: RoutineChatWaker | null = null;
export function setRoutineChatWaker(value: RoutineChatWaker | null): void {
  routineChatWaker = value;
}
export function wakeRoutineChat(sessionId: string, turn: RoutineChatWakeTurn): Promise<RoutineChatWakeResult> {
  return routineChatWaker ? routineChatWaker(sessionId, turn) : Promise.resolve({ status: "not-open" });
}

// The live main window renderer whose chat tile shows `sessionId`, or null when no open tile holds it. Prompt callers apply their own routing policy.
export function findSessionMainWindowContents(sessionId: string | undefined): WebContents | null {
  if (sessionId === undefined) return null;
  const holder = sessionContentsLookup?.(sessionId) ?? null;
  return holder && !holder.isDestroyed() && mainWindowForContents(holder) ? holder : null;
}

/** The registration of the window that holds the session, for an extension start. Resolve it again at each check and never
 * substitute the focused window. A crashed renderer keeps it: the start may need no card, and a card has its own checks. */
export function findSessionSurface(sessionId: string | undefined) {
  const holder = findSessionMainWindowContents(sessionId);
  return registeredSurface(surfaceForContents(holder));
}

/** The question gate receives only the registered address of the current recipient: the window that shows the conversation, here or on a paired computer. */
export function resolveQuestionSurface(sessionId: string | undefined) {
  return surfaceForContents(findSessionMainWindowContents(sessionId) ?? getMainWindow()?.webContents);
}

// The renderer that last sent the side chat a turn. The side chat is one conversation drawn in whichever window's panel the user typed it in; its
// workspace tools (terminal_read, the browser tools) reach that window.
let sideChatOwnerContents: WebContents | null = null;
export function setSideChatOwnerContents(contents: WebContents | null): void {
  sideChatOwnerContents = contents;
}

// The live main window the side chat was last driven from, or null.
export function sideChatOwnerWindow(): MainWindow | null {
  const owner = sideChatOwnerContents;
  return owner && !owner.isDestroyed() ? mainWindowForContents(owner) : null;
}

// @internal test-only reset for isolated module-state tests.
export function resetMainWindowsForTests(): void {
  for (const { contents, onDestroyed, attachment } of mainWindows.values()) {
    contents.off?.("destroyed", onDestroyed);
    attachment.detach();
  }
  updateApprovalSurface({ kind: "surface/focused", surface: null });
  mainWindows.clear();
  focusHistory.length = 0;
  focusedMainWindowId = null;
  primaryMainWindowId = null;
  sessionContentsLookup = null;
  conversationsIn = null;
  sideChatOwnerContents = null;
}

let tray: Tray | null = null;
export function getTray(): Tray | null {
  return tray;
}
export function setTray(value: Tray | null): void {
  tray = value;
}

let services: AppServices | null = null;
export function getServices(): AppServices | null {
  return services;
}
export function setServices(value: AppServices | null): void {
  if (value !== null) requireServiceShutdown();
  services = value;
}

// Hold deep links and boot-install notices until the Marketplace tab opens.
let pendingGitMarketplaceLink: { link: GitMarketplaceDeepLink; deferredUntilFocus: boolean } | null = null;
export function setPendingGitMarketplaceLink(link: GitMarketplaceDeepLink, { deferredUntilFocus = false } = {}): void {
  pendingGitMarketplaceLink = { link, deferredUntilFocus };
}
export function releaseDeferredGitMarketplaceLink(): boolean {
  if (!pendingGitMarketplaceLink?.deferredUntilFocus) return false;
  pendingGitMarketplaceLink.deferredUntilFocus = false;
  return true;
}
export function takePendingGitMarketplaceLink(): GitMarketplaceDeepLink | null {
  if (!pendingGitMarketplaceLink || pendingGitMarketplaceLink.deferredUntilFocus) return null;
  const { link } = pendingGitMarketplaceLink;
  pendingGitMarketplaceLink = null;
  return link;
}

// One abortable lifetime covers marketplace IPC, progress, and deep links; shutdown stops publication after current work finishes.
const marketplaceLifetime = new AbortController();
export function getMarketplaceLifetime(): AbortController {
  return marketplaceLifetime;
}

let bootInstallNotice: BootInstallNoticeView | null = null;
// Set by the boot-install step; an empty notice clears it.
export function setBootInstallNotice(value: BootInstallNoticeView | null): void {
  bootInstallNotice = value && !bootInstallNoticeIsEmpty(value) ? value : null;
}
export function getBootInstallNotice(): BootInstallNoticeView | null {
  return bootInstallNotice;
}

let pendingAveUri: string | null = null;
export function getPendingAveUri(): string | null {
  return pendingAveUri;
}
export function setPendingAveUri(value: string | null): void {
  pendingAveUri = value;
}

let lastRendererReloadAt = 0;
export function getLastRendererReloadAt(): number {
  return lastRendererReloadAt;
}
export function setLastRendererReloadAt(value: number): void {
  lastRendererReloadAt = value;
}

let rendererReloadReady = false;
export function isRendererReloadReady(): boolean {
  return rendererReloadReady;
}
export function setRendererReloadReady(value: boolean): void {
  rendererReloadReady = value;
}

let pendingRendererReload = false;
export function isPendingRendererReload(): boolean {
  return pendingRendererReload;
}
export function setPendingRendererReload(value: boolean): void {
  pendingRendererReload = value;
}

let appShutdownStarted = false;
export function isAppShutdownStarted(): boolean {
  return appShutdownStarted;
}
export function setAppShutdownStarted(value: boolean): void {
  appShutdownStarted = value;
}

let appShutdownCompleted = false;
export function isAppShutdownCompleted(): boolean {
  return appShutdownCompleted;
}
export function setAppShutdownCompleted(value: boolean): void {
  appShutdownCompleted = value;
}

export { isAppQuitRequested, setAppQuitRequested } from "./app-quit-intent.js";
