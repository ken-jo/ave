import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { trackPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import { USER_GESTURE_LIFETIME_MS } from "../../../shared/chat-origin.js";
import type { IpcDeps } from "../../types.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: vi.fn(() => "") },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  webContents: { fromId: vi.fn() },
}));
const startServer = vi.fn(async () => ({ connected: true }));
const undoRemove = vi.fn(async () => undefined);
const clearApiKey = vi.fn(async () => undefined);
const clearBundledApiKey = vi.fn(async () => undefined);
const bundledCredentialRefForConfigId = vi.fn(() => null as { packageRef: { kind: "plugin"; name: string }; server: string } | null);
const permissionEvents = trackPermissionEvents();
const activeIntent = { inputOrigin: "user-keyboard", userActivation: true };

function getHandler(channel: string) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return handler;
}

async function register() {
  const { registerPluginsHandlers } = await import("../plugins.js");
  registerPluginsHandlers({ pluginRuntime: { subscribePluginStateChange: vi.fn(() => () => undefined) },
    mcpManager: { getManagementState: async () => ({ servers: { notes: { fingerprint: "a".repeat(64),
      image: { path: "/opt/notes", identity: "b".repeat(64) } } } }), startServer, undoRemove, clearApiKey, clearBundledApiKey, bundledCredentialRefForConfigId } } as unknown as IpcDeps);
  const contents = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false, isFocused: () => true });
  testSurface(contents);
  securitySettingsGestures.observe(contents as never);
  return { contents, event: { sender: contents, senderFrame: contents.mainFrame } };
}

beforeEach(() => { vi.clearAllMocks(); bundledCredentialRefForConfigId.mockReturnValue(null); });

describe("MCP server start authority", () => {
  it("requires a main-observed native gesture and consumes it once", async () => {
    const { contents, event } = await register();
    const start = getHandler(CHANNELS.mcp.startServer);
    await expect(start(event, "local-notes", "a".repeat(64), activeIntent)).rejects.toThrow("user-keyboard-required");
    expect(startServer).not.toHaveBeenCalled();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(start(event, "local-notes", "a".repeat(64), activeIntent)).resolves.toEqual({ connected: true });
    expect(startServer).toHaveBeenCalledExactlyOnceWith("local-notes", "a".repeat(64), undefined, expect.any(Function));
    await expect(start(event, "local-notes", undefined, activeIntent)).rejects.toThrow("user-keyboard-required");
    expect(permissionEvents().filter((entry) => entry.event === "mcp_server_start_refused")).toHaveLength(2);
  });

  it("forwards a scoped review only from a native Settings confirmation", async () => {
    const { contents, event } = await register();
    const start = getHandler(CHANNELS.mcp.startServer);
    const access = { sites: ["registry.example.test"], deniedSites: [], folders: ["/fixtures/data"] };
    const change = { mode: "on", access, accessRevision: "b".repeat(64) };
    const fingerprint = "a".repeat(64);
    await expect(start(event, "notes", fingerprint, activeIntent, change)).rejects.toThrow("user-keyboard-required");
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(start(event, "notes", fingerprint, activeIntent, { ...change, access: { ...access, profileKey: "client" } }))
      .rejects.toThrow("invalid-mcp-route");
    await expect(start(event, "notes", fingerprint, activeIntent, change)).resolves.toEqual({ connected: true });
    expect(startServer).toHaveBeenCalledExactlyOnceWith("notes", fingerprint, change, expect.any(Function));
  });

  it("refuses a focused click with no issued Off review", async () => {
    const { contents, event } = await register();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(getHandler(CHANNELS.mcp.startServer)(event, "notes", "a".repeat(64), activeIntent,
      { mode: "off", image: "b".repeat(64) })).rejects.toThrow();
    expect(startServer).not.toHaveBeenCalled();
  });

  async function issue(event: Awaited<ReturnType<typeof register>>["event"]) {
    event.sender.emit("before-mouse-event", {}, { type: "mouseUp" });
    const state = await getHandler(CHANNELS.mcp.managementState)(event, "notes", activeIntent) as { servers: { notes: { offReviewId: string } } };
    expect(state.servers.notes.offReviewId).toBeTruthy();
    return state.servers.notes.offReviewId;
  }

  it.each(["server", "definition", "image", "surface", "expiry", "blur", "same-input"])("refuses a changed Off review (%s) and replay", async cause => {
    const { event, contents } = await register();
    const start = getHandler(CHANNELS.mcp.startServer);
    const ticket = await issue(event);
    const other = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isFocused: () => true, isDestroyed: () => false });
    securitySettingsGestures.observe(other as never);
    const source = cause === "surface" ? { sender: other, senderFrame: other.mainFrame } : event;
    if (cause === "blur") contents.emit("blur");
    if (cause === "expiry") vi.useFakeTimers();
    try {
      if (cause === "expiry") vi.advanceTimersByTime(61_000);
      if (cause !== "same-input") source.sender.emit("before-mouse-event", {}, { type: "mouseUp" });
      await expect(start(source, cause === "server" ? "other" : "notes", (cause === "definition" ? "d" : "a").repeat(64),
        activeIntent, { mode: "off", image: (cause === "image" ? "c" : "b").repeat(64), reviewId: ticket })).rejects.toThrow();
      contents.emit("before-mouse-event", {}, { type: "mouseUp" });
      await expect(start(event, "notes", "a".repeat(64), activeIntent,
        { mode: "off", image: "b".repeat(64), reviewId: ticket })).rejects.toThrow();
      expect(startServer).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("binds a route change to the live main frame and invalidates the receipt on blur", async () => {
    const { contents, event } = await register();
    const start = getHandler(CHANNELS.mcp.startServer);
    const fingerprint = "a".repeat(64);
    const reviewId = await issue(event);
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(start(event, "notes", fingerprint, activeIntent, { mode: "off" })).rejects.toThrow("invalid-mcp-route");
    const change = { mode: "off", image: "b".repeat(64), reviewId };
    await start(event, "notes", fingerprint, activeIntent, change);
    const owner = vi.mocked(startServer).mock.calls[0].at(-1) as unknown as () => boolean;
    expect(owner()).toBe(true);
    contents.emit("blur");
    expect(owner()).toBe(false);
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(start(event, "notes", fingerprint, activeIntent, change)).rejects.toThrow();
    expect(startServer).toHaveBeenCalledOnce();
  });

  it("refuses a stale native input although the renderer asserts an active intent", async () => {
    vi.useFakeTimers();
    try {
      const { contents, event } = await register();
      contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
      vi.advanceTimersByTime(USER_GESTURE_LIFETIME_MS + 1);
      await expect(getHandler(CHANNELS.mcp.startServer)(event, "local-notes", "a".repeat(64), activeIntent)).rejects.toThrow("user-keyboard-required");
      expect(startServer).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("does not let the input that started a server also restore another one", async () => {
    const { contents, event } = await register();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(getHandler(CHANNELS.mcp.startServer)(event, "local-notes", "a".repeat(64), activeIntent)).resolves.toEqual({ connected: true });
    await expect(getHandler(CHANNELS.mcp.undoRemove)(event, "other-notes", activeIntent)).rejects.toThrow("user-keyboard-required");
    expect(undoRemove).not.toHaveBeenCalled();
  });

  const gestured: Array<[string, { mock: { calls: unknown[][] } }, unknown[]]> = [
    [CHANNELS.mcp.startServer, startServer, ["notes", "a".repeat(64), activeIntent]],
    [CHANNELS.mcp.undoRemove, undoRemove, ["notes", activeIntent]],
    [CHANNELS.mcp.clearApiKey, clearApiKey, ["notes", activeIntent]],
  ];

  it.each(gestured)("%s: a click dies with its window's focus before the core acts on it", async (channel, effect, args) => {
    const { contents, event } = await register();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    const request = getHandler(channel)(event, ...args);
    contents.emit("blur");
    await expect(request).rejects.toThrow("user-keyboard-required");
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(gestured)("%s: one click serves one of two requests, and only the window that got it", async (channel, effect, args) => {
    const { contents, event } = await register();
    const other = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false, isFocused: () => true });
    testSurface(other);
    securitySettingsGestures.observe(other as never);
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(getHandler(channel)({ sender: other, senderFrame: other.mainFrame }, ...args)).rejects.toThrow("user-keyboard-required");
    const answers = await Promise.allSettled([1, 2].map(() => getHandler(channel)(event, ...args)));
    expect(answers.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(effect).toHaveBeenCalledOnce();
  });

  it.each(["close", "navigation", "new input"] as const)("withdraws a running start after %s", async cause => {
    const { contents, event } = await register();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await getHandler(CHANNELS.mcp.startServer)(event, "notes", "a".repeat(64), activeIntent);
    const owner = vi.mocked(startServer).mock.calls[0].at(-1) as unknown as () => boolean;
    expect(owner()).toBe(true);
    if (cause === "close") contents.emit("destroyed");
    if (cause === "navigation") contents.emit("did-start-navigation");
    if (cause === "new input") contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    expect(owner()).toBe(false);
  });

  it("refuses expired renderer activation despite earlier native input", async () => {
    const { contents, event } = await register();
    const start = getHandler(CHANNELS.mcp.startServer);
    const undo = getHandler(CHANNELS.mcp.undoRemove);
    contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
    await expect(start(event, "local-notes", "a".repeat(64), { inputOrigin: "user-keyboard", userActivation: false })).rejects.toThrow("user-keyboard-required");
    await expect(undo(event, "local-notes", { inputOrigin: "user-keyboard", userActivation: false })).rejects.toThrow("user-keyboard-required");
    expect(startServer).not.toHaveBeenCalled();
    expect(undoRemove).not.toHaveBeenCalled();
  });

  it("refuses a host subframe even when the window has native input", async () => {
    const { contents, event } = await register();
    contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
    const result = await getHandler(CHANNELS.mcp.startServer)({ ...event, senderFrame: { ...event.senderFrame } }, "local-notes");
    expect(result).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(startServer).not.toHaveBeenCalled();
    await expect(getHandler(CHANNELS.mcp.undoRemove)({ ...event, senderFrame: { ...event.senderFrame } }, "local-notes")).rejects.toThrow("unauthorized-frame");
    expect(undoRemove).not.toHaveBeenCalled();
  });

  it("requires the same shared native authority for undo", async () => {
    const { contents, event } = await register();
    const undo = getHandler(CHANNELS.mcp.undoRemove);
    await expect(undo(event, "local-notes", activeIntent)).rejects.toThrow("user-keyboard-required");
    contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
    await expect(undo(event, "local-notes", activeIntent)).resolves.toBeUndefined();
    expect(undoRemove).toHaveBeenCalledExactlyOnceWith("local-notes");
  });
});

describe("MCP credential clear authority", () => {
  it("requires current activation, native input and the main frame", async () => {
    const { contents, event } = await register();
    const clear = getHandler(CHANNELS.mcp.clearApiKey);
    contents.emit("before-input-event", {}, { type: "keyDown", isAutoRepeat: false });
    await expect(clear(event, "local-notes", { inputOrigin: "user-keyboard", userActivation: false })).rejects.toThrow("user-keyboard-required");
    await expect(clear({ ...event, senderFrame: { ...event.senderFrame } }, "local-notes", activeIntent)).rejects.toThrow("unauthorized-frame");
    expect(clearApiKey).not.toHaveBeenCalled();
    await expect(clear(event, "local-notes", activeIntent)).resolves.toBeUndefined();
    expect(clearApiKey).toHaveBeenCalledExactlyOnceWith("local-notes");
    await expect(clear(event, "local-notes", activeIntent)).rejects.toThrow("user-keyboard-required");
  });

  it("routes a bundled credential through its owning package lifecycle", async () => {
    const { contents, event } = await register();
    const ref = { packageRef: { kind: "plugin" as const, name: "meeting-kit" }, server: "notes" };
    bundledCredentialRefForConfigId.mockReturnValue(ref);
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(getHandler(CHANNELS.mcp.clearApiKey)(event, 'bundled:["plugin","meeting-kit","notes"]', activeIntent)).resolves.toBeUndefined();
    expect(clearBundledApiKey).toHaveBeenCalledExactlyOnceWith(ref.packageRef, ref.server);
    expect(clearApiKey).not.toHaveBeenCalled();
  });
});
