import { DEFAULT_APPEARANCE } from "../shared/appearance-settings.js";
import { LINK_WINDOW_SHELL_ARGUMENT } from "../shared/preload-bundles.js";
import { runInNewContext } from "node:vm";
/** Preload asset URLs must not depend on a splash-phase data: location. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS, MAIN_CHAT_GROUP_ID } from "../contract/app-contract.js";
import type { SubAgentTranscriptRequest, SubAgentTranscriptResult } from "../shared/subagent-transcript.js";
import type { AgentObservationEvent } from "../shared/agent-observation.js";
import { ROUTINES, WORK_BOARD } from "../shared/ipc-channels.js";
import type { AveApi, AvePreviewApi } from "../ui/renderer/types.js";
import { DEFAULT_TOUR_STATE, type TourStateReadResult } from "../shared/tour-contract.js";

const exposed = new Map<string, unknown>();
const mockInvoke = vi.fn();
const mockSendSync = vi.fn(() => ({ ok: true, appearance: DEFAULT_APPEARANCE, glass: "unsupported" }));
const mockSend = vi.fn();
const mockOn = vi.fn();
const mockRemoveListener = vi.fn();
const mockUserActivation = { isActive: false };
Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("file:///Applications/Ave.app/dist/index.html") });

vi.mock("../preload/browser-native-input.js", () => ({ installBrowserNativeInput: vi.fn() }));
const originalDebugStreamEnv = process.env.VITE_DEBUG_STREAM;
const originalAveDebugStreamEnv = process.env.AVE_DEBUG_STREAM;
const originalAveDevEnv = process.env.AVE_DEV;
const originalAveE2eEnv = process.env.AVE_E2E;
const originalAveDevConsoleEnv = process.env.AVE_DEV_CONSOLE;

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn((key: string, value: unknown) => {
      exposed.set(key, value);
    }),
  },
  ipcRenderer: {
    sendSync: mockSendSync,
    invoke: mockInvoke,
    send: mockSend,
    on: mockOn,
    removeListener: mockRemoveListener,
  },
}));

// Define navigator when absent so defineProperty works across test runtimes.
if (typeof globalThis.navigator !== "object" || globalThis.navigator === null) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
}
Object.defineProperty(globalThis.navigator, "userActivation", {
  configurable: true,
  value: mockUserActivation,
});

type UserKeyboardIntentSnapshot = import("../shared/chat-origin.js").UserKeyboardIntentSnapshot;

async function loadAveApi(): Promise<Record<string, unknown>> {
  await import("../preload.js");
  const api = exposed.get("aveApi");
  if (!api || typeof api !== "object") {
    throw new Error("aveApi was not exposed");
  }
  return api as Record<string, unknown>;
}

async function loadAveNamespace(): Promise<Record<string, unknown>> {
  await import("../preload.js");
  const ave = exposed.get("ave");
  if (!ave || typeof ave !== "object") {
    throw new Error("ave was not exposed");
  }
  return ave as Record<string, unknown>;
}

describe("preload — plugin webview asset URLs", () => {
  beforeEach(() => {
    exposed.clear();
    mockInvoke.mockReset();
    mockSendSync.mockReset().mockReturnValue({ ok: true, appearance: DEFAULT_APPEARANCE, glass: "unsupported" });
    mockSend.mockReset();
    mockOn.mockReset();
    mockRemoveListener.mockReset();
    mockUserActivation.isActive = false;
    vi.resetModules();
    delete process.env.VITE_DEBUG_STREAM;
    delete process.env.AVE_DEBUG_STREAM;
    delete process.env.AVE_DEV;
    delete process.env.AVE_E2E;
    delete process.env.AVE_DEV_CONSOLE;
  });

  it("routes tour requests and validates replay and preference events", async () => {
    const { tour } = await loadAveApi() as unknown as AveApi;
    const read: TourStateReadResult = {
      ok: true, state: DEFAULT_TOUR_STATE,
      decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
    };
    mockInvoke.mockResolvedValueOnce(read);
    expect(await tour.getState()).toEqual(read);
    await tour.markSeen("terminal-tab-v1");
    await tour.setGuideHidden(true);
    await tour.completeMilestone("first-tool-tab");
    await tour.setTipsEnabled(false);
    await tour.claimAutoTip("approval-card-v1");
    await tour.ackShown("example-token");
    await tour.release("example-token");
    expect(mockInvoke.mock.calls).toEqual([
      [CHANNELS.tour.getState],
      [CHANNELS.tour.markSeen, { scenarioId: "terminal-tab-v1" }],
      [CHANNELS.tour.setGuideHidden, { hidden: true }],
      [CHANNELS.tour.completeMilestone, { milestoneId: "first-tool-tab" }],
      [CHANNELS.tour.setTipsEnabled, { enabled: false }],
      [CHANNELS.tour.claimAutoTip, { scenarioId: "approval-card-v1" }],
      [CHANNELS.tour.ackShown, { token: "example-token" }],
      [CHANNELS.tour.release, { token: "example-token" }],
    ]);

    const handleStart = vi.fn();
    const unsubscribe = tour.onStart(handleStart);
    const listener = mockOn.mock.calls.find(([channel]) => channel === CHANNELS.tour.start)?.[1];
    expect(listener).toBeTypeOf("function");
    listener({}, { scenarioId: "unknown-tour" });
    listener({}, { scenarioId: "welcome-v1" });
    expect(handleStart).toHaveBeenCalledExactlyOnceWith({ scenarioId: "welcome-v1" });
    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.tour.start, listener);

    const handleReleaseSeen = vi.fn();
    const unwatchRelease = tour.onReleaseSeen(handleReleaseSeen);
    const releaseListener = mockOn.mock.calls.find(([channel]) => channel === CHANNELS.tour.releaseSeen)?.[1];
    releaseListener({}, { scenarioId: "terminal-tab-v1" });
    releaseListener({}, { scenarioId: "release-0.16.1" });
    releaseListener({}, { scenarioId: "release-0.16.0" });
    expect(handleReleaseSeen).toHaveBeenCalledExactlyOnceWith("release-0.16.0");
    unwatchRelease();
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.tour.releaseSeen, releaseListener);

    const handleTips = vi.fn();
    const handleAvailable = vi.fn();
    const unwatchTips = tour.onTipsEnabledChanged(handleTips);
    const unwatchAvailable = tour.onAutoTipAvailable(handleAvailable);
    const tipsListener = mockOn.mock.calls.find(([channel]) => channel === CHANNELS.tour.tipsEnabledChanged)?.[1];
    const availableListener = mockOn.mock.calls.find(([channel]) => channel === CHANNELS.tour.autoTipAvailable)?.[1];
    tipsListener({}, { enabled: "false" });
    tipsListener({}, { enabled: false });
    availableListener({});
    expect(handleTips).toHaveBeenCalledExactlyOnceWith(false);
    expect(handleAvailable).toHaveBeenCalledExactlyOnceWith();
    unwatchTips();
    unwatchAvailable();
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.tour.tipsEnabledChanged, tipsListener);
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.tour.autoTipAvailable, availableListener);
  });

  it("forwards the Settings source token on config and secret writes", async () => {
    const ave = await loadAveNamespace();
    const pluginConfig = ave.pluginConfig as Window["ave"]["pluginConfig"];
    const token = "local:fixture-source";

    await pluginConfig.set("extension", token, { note: "saved" });
    await pluginConfig.setSecret("extension", token, "token", "");

    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.plugins.configSet, "extension", token, { note: "saved" });
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.plugins.configSecretSet, "extension", token, "token", "");
  });

  it("keeps a provisional blank document unprivileged until the app document loads", async () => {
    const location = globalThis.location;
    try {
      Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("about:blank") });
      await import("../preload.js");
      expect(exposed.size).toBe(0);
      expect(mockSendSync).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockOn).not.toHaveBeenCalled();
      Object.defineProperty(globalThis, "location", { configurable: true, value: location });
      vi.resetModules();
      await loadAveApi();
      expect(exposed.has("aveApi")).toBe(true);
      expect(mockSendSync).toHaveBeenCalledExactlyOnceWith(CHANNELS.settings.initialAppearance);
    } finally {
      Object.defineProperty(globalThis, "location", { configurable: true, value: location });
    }
  });

  it("forwards routine changes without exposing the IPC event and removes the listener on unsubscribe", async () => {
    const api = await loadAveApi() as unknown as AveApi;
    const changed = vi.fn();
    const unsubscribe = api.onRoutinesChanged(changed);
    const [, listener] = mockOn.mock.calls.find(([channel]) => channel === ROUTINES.changed) ?? [];
    expect(listener).toBeTypeOf("function");
    listener({ sender: {} });
    expect(changed).toHaveBeenCalledExactlyOnceWith();
    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledExactlyOnceWith(ROUTINES.changed, listener);
  });

  it("registers history listeners before readiness and disables replay only after the last unsubscribe", async () => {
    mockInvoke.mockResolvedValue({ ok: true });
    const api = await loadAveApi() as unknown as AveApi;
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = api.onNotificationToast?.(first);
    const unsubscribeSecond = api.onNotificationToast?.(second);
    if (!unsubscribeFirst || !unsubscribeSecond) throw new Error("Missing history subscription");
    expect(mockOn.mock.calls.filter(([channel]) => channel === CHANNELS.notification.toast)).toHaveLength(2);
    expect(mockInvoke).toHaveBeenCalledExactlyOnceWith(CHANNELS.notification.toast, { ready: true });
    expect(mockOn.mock.invocationCallOrder[0]).toBeLessThan(mockInvoke.mock.invocationCallOrder[0]);
    unsubscribeFirst();
    unsubscribeFirst();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    unsubscribeSecond();
    expect(mockRemoveListener).toHaveBeenCalledTimes(2);
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.notification.toast, { ready: false });
    const unsubscribeAgain = api.onNotificationToast?.(first);
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.notification.toast, { ready: true });
    unsubscribeAgain?.();
  });

  it("reads fresh main-owned appearance synchronously on every preload start", async () => {
    const { readInitialAppearance } = await import("../preload/internal-surface.js");
    expect(readInitialAppearance()).toEqual({ appearance: DEFAULT_APPEARANCE, glass: "unsupported" });
    mockSendSync.mockReturnValue({ ok: true, appearance: { ...DEFAULT_APPEARANCE, darkScheme: "nord" }, glass: "on" });
    expect(readInitialAppearance()).toMatchObject({ appearance: { darkScheme: "nord" }, glass: "on" });
    expect(mockSendSync).toHaveBeenLastCalledWith(CHANNELS.settings.initialAppearance);
  });

  it("fails clearly when main omits the glass flag", async () => {
    mockSendSync.mockReturnValue({ ok: true, appearance: DEFAULT_APPEARANCE } as never);
    const { readInitialAppearance } = await import("../preload/internal-surface.js");
    expect(() => readInitialAppearance()).toThrow("Invalid initial appearance glass flag");
  });

  it("rejects a glass flag outside the three states, including the old boolean", async () => {
    const { readInitialAppearance } = await import("../preload/internal-surface.js");
    for (const glass of [true, false, "mica", null]) {
      mockSendSync.mockReturnValue({ ok: true, appearance: DEFAULT_APPEARANCE, glass } as never);
      expect(() => readInitialAppearance()).toThrow("Invalid initial appearance glass flag");
    }
  });

  it.each([
    ["on", true, true],
    ["reduced", false, true],
    ["unsupported", false, false],
  ] as const)("marks the document for glass state %s", async (glass, drawn, capable) => {
    const { applyInitialAppearance } = await import("../preload/internal-surface.js");
    // Preload runs before the page's DOM library exists; a bare root is all applyInitialAppearance touches.
    const attributes = new Map<string, string>();
    const root: { lang?: string; setAttribute: (name: string, value: string) => void; style: object } = {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      style: { setProperty: () => {}, removeProperty: () => {} },
    };
    vi.stubGlobal("document", { documentElement: root, defaultView: null });
    try {
      applyInitialAppearance({ appearance: { ...DEFAULT_APPEARANCE, language: "ko" }, glass });
      expect(attributes.get("data-platform")).toBe(process.platform);
      // The saved language, before the first paint, for index.html's static splash status line.
      expect(root.lang).toBe("ko");
      expect(attributes.has("data-glass")).toBe(drawn);
      expect(attributes.has("data-glass-capable")).toBe(capable);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails clearly when main refuses an appearance read", async () => {
    mockSendSync.mockReturnValue({ ok: false, error: "unauthorized-frame" } as never);
    const { readInitialAppearance } = await import("../preload/internal-surface.js");
    expect(() => readInitialAppearance()).toThrow("Initial appearance unavailable");
  });

  it("starts the link shell preload without appearance and keeps its window controls", async () => {
    const originalArgv = process.argv;
    process.argv = [...originalArgv, LINK_WINDOW_SHELL_ARGUMENT];
    mockSendSync.mockImplementation(() => { throw new Error("Link shells must not request appearance"); });
    try {
      await loadAveApi();
      expect(mockSendSync).not.toHaveBeenCalled();
      expect(exposed.get("__aveInitialAppearance")).toBeNull();
      expect(exposed.get("avePlatform")).toBeDefined();
      const windowApi = exposed.get("aveWindow") as { close: () => Promise<void> };
      const { buildTitlebarButtonScript } = await import("../main/window-titlebar-shell.js");
      for (const platform of ["win32", "linux"] as const) {
        const clicks = new Map<string, () => unknown>();
        const document = { getElementById: (id: string) => ({
          addEventListener: (event: string, handler: () => unknown) => { if (event === "click") clicks.set(id, handler); },
        }) };
        runInNewContext(buildTitlebarButtonScript({ platform, title: "Link shell" }), { document, window: { aveWindow: windowApi } });
        expect(clicks.has("close")).toBe(true);
        await clicks.get("close")!();
      }
      expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.window.close);
      expect(mockInvoke).toHaveBeenCalledTimes(2);
    } finally { process.argv = originalArgv; }
  });

  it("still requires appearance before exposing the app renderer bridges", async () => {
    mockSendSync.mockReturnValue({ ok: false, error: "unauthorized-frame" } as never);
    await expect(loadAveApi()).rejects.toThrow("Initial appearance unavailable");
    expect(exposed.size).toBe(0);
    expect(mockSendSync).toHaveBeenCalledWith(CHANNELS.settings.initialAppearance);
  });

  it("limits the window channels and publishes the approved worlds", async () => {
    const api = await loadAveApi();
    expect(mockSendSync).toHaveBeenCalledExactlyOnceWith(CHANNELS.settings.initialAppearance);
    expect(exposed.get("__aveInitialAppearance")).toEqual(DEFAULT_APPEARANCE);
    expect(Object.keys(CHANNELS.window)).toEqual([
      "minimize", "toggleMaximize", "close", "maximizedChanged", "fullscreenChanged",
    ]);
    expect([...exposed.keys()].sort()).toEqual([
      "__aveDevMode", "__aveInitialAppearance", "ave", "aveApi", "aveDrop", "aveHost", "avePlatform", "aveWindow",
    ]);
    const ave = await loadAveNamespace();
    for (const namespace of ["permission", "approval", "userApproval", "policy", "mcp"]) {
      expect(api).not.toHaveProperty(namespace);
      expect(ave[namespace]).toBeTypeOf("object");
    }
  });

  it.each(["rendered", "release"] as const)("passes only the read-only %s observation acknowledgement", async (action) => {
    const preview = (await loadAveNamespace()).preview as AvePreviewApi;
    const request = { action, targetId: "11111111-1111-4111-8111-111111111111", sessionId: "document-session", seq: 3 };
    await preview.acknowledgeObservation(request);
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.preview.observationAck, request);
    expect(Object.keys(request).sort()).toEqual(["action", "seq", "sessionId", "targetId"]);
  });

  it("passes only the bounded browser preview request and subscribes to transient frames", async () => {
    const preview = (await loadAveNamespace()).preview as AvePreviewApi;
    const request = { action: "rendered" as const, targetId: "11111111-1111-4111-8111-111111111111", sessionId: "browser-session",
      tabId: "tab-1", frame: 2 };
    await preview.requestObservationPreview(request);
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.preview.observationPreview, request);
    const handler = vi.fn();
    const unsubscribe = preview.onObservationPreview(handler);
    const listener = mockOn.mock.calls.findLast(([channel]) => channel === CHANNELS.preview.observationPreviewFrames)?.[1] as
      (event: unknown, message: unknown) => void;
    const message = { targetId: request.targetId, sessionId: request.sessionId, tabId: "tab-1", kind: "state", state: "updating" };
    listener({}, message);
    expect(handler).toHaveBeenCalledWith(message);
    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.preview.observationPreviewFrames, listener);
  });

  it("preserves preview reads and adds a session binding only when supplied", async () => {
    const preview = (await loadAveNamespace()).preview as AvePreviewApi;
    await preview.readDocument("/workspace/budget.xlsx", 0);
    await preview.readDocument("/workspace/budget.xlsx", 1, "document-session");
    expect(mockInvoke.mock.calls).toEqual([
      [CHANNELS.preview.readDocument, "/workspace/budget.xlsx", 0],
      [CHANNELS.preview.readDocument, "/workspace/budget.xlsx", 1, "document-session"],
    ]);
  });

  it("passes the optional text observation session through the existing read channel", async () => {
    const preview = (await loadAveNamespace()).preview as AvePreviewApi;
    await preview.readFile("src/value.ts");
    await preview.readFile("src/value.ts", { workspaceRoot: "/workspace", sessionId: "document-session" });
    expect(mockInvoke.mock.calls).toEqual([
      [CHANNELS.preview.readFile, "src/value.ts"],
      [CHANNELS.preview.readFile, "src/value.ts", { workspaceRoot: "/workspace", sessionId: "document-session" }],
    ]);
  });

  it("subscribes to local agent observations and removes the same listener", async () => {
    const preview = (await loadAveNamespace()).preview as AvePreviewApi;
    const handler = vi.fn();
    const unsubscribe = preview.onAgentObservation(handler);
    expect(mockOn).toHaveBeenCalledWith(CHANNELS.preview.observationEvents, expect.any(Function));
    const listener = mockOn.mock.calls.findLast(([channel]) => channel === CHANNELS.preview.observationEvents)?.[1] as
      (event: unknown, events: AgentObservationEvent[]) => void;
    const events: AgentObservationEvent[] = [{ source: "document", actor: "agent", sessionId: "document-session",
      target: { id: "11111111-1111-4111-8111-111111111111", path: "/workspace/budget.xlsx" },
      seq: 3, ts: 1_000, kind: "element", element: { kind: "cell", sheet: "Budget", row: 0, column: 1 },
      before: "12", after: "84", advisory: true },
      { source: "browser", actor: "agent", sessionId: "browser-session", target: { id: "22222222-2222-4222-8222-222222222222", path: "browser", hostSessionId: "browser-session" },
        seq: 1, ts: 1_000, kind: "action", before: null, after: { action: "click", tabId: "tab-1", rendererTabId: "browser:1",
          url: "https://example.test/", title: "Example", element: { ref: "e1", role: "button", name: "Continue", redacted: false } } }];
    listener({}, events);
    expect(handler).toHaveBeenCalledWith(events);
    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.preview.observationEvents, listener);
  });

  it("passes the terminal observation subscription on the existing acknowledgement channel", async () => {
    const preview = (await loadAveNamespace()).preview as AvePreviewApi;
    const request = { action: "subscribe-terminal" as const, sessionId: "terminal-session" };
    await preview.acknowledgeObservation(request);
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.preview.observationAck, request);
    expect(Object.keys(request).sort()).toEqual(["action", "sessionId"]);
  });

  afterEach(() => {
    if (originalDebugStreamEnv === undefined) {
      delete process.env.VITE_DEBUG_STREAM;
    } else {
      process.env.VITE_DEBUG_STREAM = originalDebugStreamEnv;
    }
    if (originalAveDebugStreamEnv === undefined) {
      delete process.env.AVE_DEBUG_STREAM;
    } else {
      process.env.AVE_DEBUG_STREAM = originalAveDebugStreamEnv;
    }
    if (originalAveDevEnv === undefined) {
      delete process.env.AVE_DEV;
    } else {
      process.env.AVE_DEV = originalAveDevEnv;
    }
    if (originalAveE2eEnv === undefined) {
      delete process.env.AVE_E2E;
    } else {
      process.env.AVE_E2E = originalAveE2eEnv;
    }
    if (originalAveDevConsoleEnv === undefined) {
      delete process.env.AVE_DEV_CONSOLE;
    } else {
      process.env.AVE_DEV_CONSOLE = originalAveDevConsoleEnv;
    }
  });


  it("bridges the private Studio domain through its declared channels", async () => {
    mockInvoke.mockResolvedValue({ ok: true, value: [] });
    const api = await loadAveApi();
    const studio = api["pluginStudio"] as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await studio["listDrafts"]!();
    await studio["readDraft"]!("team-kit");
    await studio["writeDraft"]!({ name: "team-kit" });
    await studio["previewInstallFromFile"]!();
    await studio["exportInstalled"]!("team-kit", true);
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.pluginStudio.listDrafts);
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.pluginStudio.readDraft, "team-kit");
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.pluginStudio.writeDraft, { name: "team-kit" });
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.pluginStudio.previewInstallFromFile);
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.pluginStudio.exportInstalled, "team-kit", true);
  });

  it.each(["load", "send"] as const)("preserves the host pane target in a refused side-chat %s", async (operation) => {
    const refusal = { ok: false, error: "session-open-in-pane", paneTabId: "terminal:abcd1234-1", ...(operation === "load" ? { messages: [] } : {}) };
    mockInvoke.mockResolvedValueOnce(refusal);
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;
    await expect(operation === "load" ? sideChat.load("unlisted-session") : sideChat.send("prompt"))
      .resolves.toEqual(refusal);
  });

  it("routes queue snapshots to the bound main group and exact side-chat session", async () => {
    const api = await loadAveApi();
    const mainQueue = api.chatQueueInput as AveApi["chatQueueInput"];
    const sideChat = api.sideChat as NonNullable<AveApi["sideChat"]>;
    const request = { kind: "snapshot" } as const;
    await mainQueue(request);
    await sideChat.queueInput(request, "test-side-session");
    expect(mockInvoke.mock.calls).toEqual([
      [CHANNELS.chat.queueInput, request, "main"],
      [CHANNELS.sidechat.queueInput, request, "test-side-session"],
    ]);
  });

  it.each([undefined, "side-request"])("bridges side-chat send correlation %s on the existing channel", async (sendRequestId) => {
    mockInvoke.mockResolvedValueOnce({ ok: true, result: {} });
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;
    await sideChat.send("hello", [], "parent-session", sendRequestId);
    expect(mockInvoke.mock.calls).toEqual([[CHANNELS.sidechat.send, {
      input: "hello", attachments: [], originSessionId: "parent-session",
      ...(sendRequestId !== undefined ? { sendRequestId } : {}),
      inputOrigin: "queue-auto",
    }]]);
  });

  it("bridges a pane chat's surface and the side chat a view shows on send", async () => {
    mockInvoke.mockResolvedValueOnce({ ok: true, result: {} });
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;
    const sessionId = "34fd6270-309d-4e47-878b-75c0742a6ac2";
    await sideChat.send("hello", [], undefined, "side-request", { kind: "terminal", tabId: "terminal:w-1" }, sessionId);
    expect(mockInvoke.mock.calls).toEqual([[CHANNELS.sidechat.send, {
      input: "hello", attachments: [], originSessionId: undefined, sendRequestId: "side-request",
      surface: { kind: "terminal", tabId: "terminal:w-1" }, sessionId, inputOrigin: "queue-auto",
    }]]);
  });

  it.each(["queue", "immediate"] as const)("spends a gesture on the one queue command it was handed to (%s)", async mode => {
    const api = await loadAveApi();
    const capture = api.captureUserKeyboardIntent as () => UserKeyboardIntentSnapshot;
    const sideChat = api.sideChat as NonNullable<AveApi["sideChat"]>;
    const request = { kind: "add", mode: "steer", generation: crypto.randomUUID(), text: "Read README" } as const;
    const terminal = { ...request, terminalDelivery: { command: crypto.randomUUID(), mode } };
    mockUserActivation.isActive = true;
    try {
      const token = capture();
      await sideChat.queueInput(request, "pane");
      await sideChat.queueInput(terminal, "pane", token);
      await sideChat.queueInput(terminal, "pane", token);
      // A plain row needs its own gesture: it says that the person typed the words.
      await sideChat.queueInput(request, "pane", token);
      const next = capture();
      await sideChat.queueInput(request, "pane", next);
      await sideChat.queueInput(terminal, "pane", next);
      expect(mockInvoke.mock.calls).toEqual([
        [CHANNELS.sidechat.queueInput, request, "pane"],
        [CHANNELS.sidechat.queueInput, terminal, "pane", true],
        [CHANNELS.sidechat.queueInput, terminal, "pane", false],
        [CHANNELS.sidechat.queueInput, request, "pane", false],
        [CHANNELS.sidechat.queueInput, request, "pane", true],
        [CHANNELS.sidechat.queueInput, terminal, "pane", false],
      ]);
    } finally {
      mockUserActivation.isActive = false;
    }
  });

  it("reports a side-chat keyboard send as the user's only with a captured, unspent gesture token", async () => {
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => unknown;
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;
    const sent = () => mockInvoke.mock.calls.at(-1)![1] as { inputOrigin?: string; userActivation?: boolean };
    mockUserActivation.isActive = true;
    try {
      const token = capture() as UserKeyboardIntentSnapshot;
      await sideChat.send("typed", [], undefined, undefined, undefined, undefined, { inputOrigin: "user-keyboard", userIntent: token });
      expect(sent()).toMatchObject({ inputOrigin: "user-keyboard", userActivation: true });
      await sideChat.send("replayed", [], undefined, undefined, undefined, undefined, { inputOrigin: "user-keyboard", userIntent: token });
      expect(sent()).toMatchObject({ inputOrigin: "user-keyboard", userActivation: false });
      await sideChat.send("queued", [], undefined, undefined, undefined, undefined, { inputOrigin: "queue-auto" });
      expect(sent()).toMatchObject({ inputOrigin: "queue-auto" });
      expect(sent()).not.toHaveProperty("userActivation");
      const typedAddresses = ["localhost 3000"];
      const typed = () => ({ ...capture() as UserKeyboardIntentSnapshot, typedAddresses });
      await sideChat.send("typed", [], undefined, undefined, undefined, undefined, { inputOrigin: "user-keyboard", userIntent: typed() });
      expect(sent()).toMatchObject({ userActivation: true, typedAddresses });
      await (api.chatSend as (...args: unknown[]) => Promise<unknown>)("typed", undefined, "user-keyboard", typed());
      expect(sent()).toMatchObject({ userActivation: true, typedAddresses });
      await (api.chatGuide as (...args: unknown[]) => Promise<unknown>)("typed", typed());
      expect(mockInvoke.mock.calls.at(-1)?.at(-1)).toMatchObject({ userActivation: true, typedAddresses });
    } finally {
      mockUserActivation.isActive = false;
    }
  });

  it("consumes a branch click's token as the branch request leaves, so a slow fork cannot expire its auto-continue", async () => {
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => UserKeyboardIntentSnapshot;
    const branch = api["chatBranchFromCheckpoint"] as (sessionId: string, compactNum: number, userIntent?: unknown) => Promise<unknown>;
    const continueLastUser = api["chatContinueLastUser"] as (sessionId: string, authority?: unknown) => Promise<unknown>;
    vi.useFakeTimers();
    mockUserActivation.isActive = true;
    try {
      const click = capture();
      mockUserActivation.isActive = false;
      await branch("source-session", 2, click);
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:branch-from-checkpoint", {
        sessionId: "source-session", compactNum: 2, intent: { inputOrigin: "user-keyboard", userActivation: true },
      }, "main");
      // The fork and load take longer than the token's lifetime; the continue spends main's grant, not the token.
      vi.advanceTimersByTime(6_000);
      await continueLastUser("branch-session", { branchContinuation: "grant-1" });
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:continue-last-user", { sessionId: "branch-session", branchContinuation: "grant-1" }, "main");
      // The token itself was spent by the branch request.
      await branch("source-session", 2, click);
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:branch-from-checkpoint", expect.objectContaining({
        intent: { inputOrigin: "user-keyboard", userActivation: false },
      }), "main");
    } finally {
      vi.useRealTimers();
      mockUserActivation.isActive = false;
    }
  });

  it("carries each replay's gesture token to main once: edit-resend, continue and retry", async () => {
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => unknown;
    const editResend = api["chatEditResend"] as (id: string, text: string, userIntent?: unknown) => Promise<unknown>;
    const continueLastUser = api["chatContinueLastUser"] as (sessionId: string, userIntent?: unknown) => Promise<unknown>;
    const retryEffort = api["chatRetryEffort"] as (opts: unknown, userIntent?: unknown) => Promise<unknown>;
    const gesture = (activation: boolean) => ({ inputOrigin: "user-keyboard", userActivation: activation });
    mockUserActivation.isActive = true;
    try {
      const edit = capture();
      await editResend("row-1", "new", edit);
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:edit-resend", "row-1", "new", "main", gesture(true));
      await editResend("row-1", "again", edit);
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:edit-resend", "row-1", "again", "main", gesture(false));
      await continueLastUser("session-1", capture());
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:continue-last-user", { sessionId: "session-1", intent: gesture(true) }, "main");
      await continueLastUser("session-1");
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:continue-last-user", { sessionId: "session-1", intent: gesture(false) }, "main");
      await retryEffort({ enableThinking: true }, capture());
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:retry-effort", { enableThinking: true }, "main", gesture(true));
      await retryEffort({ enableThinking: true });
      expect(mockInvoke).toHaveBeenLastCalledWith("ave:chat:retry-effort", { enableThinking: true }, "main", gesture(false));
    } finally {
      mockUserActivation.isActive = false;
    }
  });

  it("bridges a pane chat's history read and its ending", async () => {
    mockInvoke.mockResolvedValue({ ok: true, sessionId: null, messages: [] });
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;
    await sideChat.paneHistory("browser:w-2");
    await sideChat.endPaneChat("browser:w-2", "closed");
    expect(mockInvoke.mock.calls).toEqual([
      [CHANNELS.sidechat.paneHistory, { tabId: "browser:w-2" }],
      [CHANNELS.sidechat.endPaneChat, { tabId: "browser:w-2", reason: "closed" }],
    ]);
  });

  it("bridges side-chat cancellation identity on the existing channel", async () => {
    const sendRequestId = "side-request";
    mockInvoke.mockResolvedValueOnce({ ok: true });
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;
    await sideChat.abort(sendRequestId);
    expect(mockInvoke.mock.calls).toEqual([[CHANNELS.sidechat.abort, { sendRequestId }]]);
  });

  it("bridges side-chat child transcripts with only the explicit owner request", async () => {
    const request: SubAgentTranscriptRequest = {
      originSessionId: "side-origin",
      childSessionId: "side-child",
    };
    const response: SubAgentTranscriptResult = {
      ok: true,
      childSessionId: request.childSessionId,
      messages: [{ index: 0, role: "assistant", content: "Persisted child answer" }],
      title: "Child transcript",
      spawnId: "side-spawn",
      originToolUseId: "side-tool-use",
    };
    mockInvoke.mockResolvedValueOnce(response);
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;

    expect(typeof sideChat.getSubAgentTranscript).toBe("function");
    const result = await sideChat.getSubAgentTranscript!(request);

    expect(result).toEqual(response);
    expect(mockInvoke.mock.calls).toEqual([[CHANNELS.sidechat.getSubAgentTranscript, request]]);
  });

  it("returns side-chat transcript refusals without a tile read", async () => {
    const request: SubAgentTranscriptRequest = {
      originSessionId: "side-origin",
      childSessionId: "foreign-child",
    };
    const response: SubAgentTranscriptResult = { ok: false, error: "sub-agent-reference-not-found" };
    mockInvoke.mockResolvedValueOnce(response);
    const api = await loadAveApi();
    const sideChat = api["sideChat"] as NonNullable<AveApi["sideChat"]>;

    expect(typeof sideChat.getSubAgentTranscript).toBe("function");
    const result = await sideChat.getSubAgentTranscript!(request);

    expect(result).toEqual(response);
    expect(mockInvoke.mock.calls).toEqual([[CHANNELS.sidechat.getSubAgentTranscript, request]]);
  });

  it("refuses a transcript file transfer outside a trusted copy dispatch", async () => {
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const transfer = buildPublicSurface().chatGroup("group-2").transcriptTransfer;
    expect(await transfer({ action: "copy", text: "selected", sessionId: "s" })).toEqual({ ok: false, error: "transfer-failed" });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it.each([MAIN_CHAT_GROUP_ID, "group-2"])("stamps every display page operation for %s", async (chatGroupId) => {
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const api = buildPublicSurface();
    const surface = chatGroupId === MAIN_CHAT_GROUP_ID ? api : api.chatGroup(chatGroupId);
    const pages = surface.transcriptPages;
    const binding = { handle: "1".repeat(32), version: "2".repeat(32) };
    const requestId = "3".repeat(32);
    const ticket = { ...binding, requestId };
    await pages.open({ requestId, sessionId: "aaaaaaaa-1111-4222-8333-444444444444", surface: { kind: "saved" } });
    await pages.read({ ...ticket, range: { direction: "latest" } });
    await pages.locate({ ...ticket, target: { kind: "user", rank: 0 } });
    await pages.ack(ticket);
    await pages.cancel(ticket);
    await pages.close(binding);
    expect(mockInvoke.mock.calls.map(([channel, , group]) => [channel, group])).toEqual(
      (["open", "read", "locate", "ack", "cancel", "close"] as const).map(key => [CHANNELS.transcript[key], chatGroupId]),
    );
  });

  it.each([MAIN_CHAT_GROUP_ID, "group-2"])("keeps tile child transcript reads scoped to %s", async (chatGroupId) => {
    const request: SubAgentTranscriptRequest = {
      originSessionId: "tile-origin",
      childSessionId: "tile-child",
    };
    const response: SubAgentTranscriptResult = { ok: true, childSessionId: request.childSessionId, messages: [] };
    mockInvoke.mockResolvedValueOnce(response);
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const publicApi = buildPublicSurface();
    const surface = chatGroupId === MAIN_CHAT_GROUP_ID ? publicApi : publicApi.chatGroup(chatGroupId);

    const result = await surface.chatGetSubAgentTranscript(request);

    expect(result).toEqual(response);
    expect(mockInvoke.mock.calls).toEqual([[CHANNELS.chat.getSubAgentTranscript, request, chatGroupId]]);
    expect("sideChat" in surface).toBe(false);
  });

  it.each([MAIN_CHAT_GROUP_ID, "tile-2"])("preserves rewind group and restore choice for %s", async (chatGroupId) => {
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const api = buildPublicSurface();
    const surface = chatGroupId === MAIN_CHAT_GROUP_ID ? api : api.chatGroup(chatGroupId);
    mockInvoke.mockResolvedValueOnce({ ok: false, error: "code-restore-conflict", conflictingFiles: ["/workspace/code.ts"] });
    expect(await surface.chatRewindTo("user-row", "both")).toEqual({ ok: false, error: "code-restore-conflict", conflictingFiles: ["/workspace/code.ts"] });
    expect(mockInvoke).toHaveBeenCalledWith(CHANNELS.chat.rewindTo, "user-row", chatGroupId, "both");
  });

  it.each([MAIN_CHAT_GROUP_ID, "tile-2"])("binds readonly turn review to %s", async (chatGroupId) => {
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const api = buildPublicSurface();
    const surface = chatGroupId === MAIN_CHAT_GROUP_ID ? api : api.chatGroup(chatGroupId);
    mockInvoke.mockResolvedValue({ ok: false, error: "turn-review-stale" });
    await expect(surface.chatGetTurnReview("expected-session")).resolves.toEqual({ ok: false, error: "turn-review-stale" });
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.chat.getTurnReview, "expected-session", chatGroupId);
  });


  it("exposes chat user-intent capture through preload", async () => {
    const api = await loadAveApi();

    expect(typeof api["captureUserKeyboardIntent"]).toBe("function");
  });

  it("keeps provider-backed usage daily summary out of the public preload surface", async () => {
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const publicApi = buildPublicSurface() as Record<string, unknown>;

    expect(publicApi["getUsageSummary"]).toBeUndefined();
    expect(typeof publicApi["getUsageRange"]).toBe("function");
    expect(publicApi["getUsageDailySummary"]).toBeUndefined();
  });

  it("exposes settings updated subscription through preload", async () => {
    const api = await loadAveApi();
    const handler = vi.fn();
    const unsubscribe = (api["onSettingsUpdated"] as (cb: (settings: unknown) => void) => () => void)(handler);

    expect(mockOn).toHaveBeenCalledWith("ave:settings:updated", expect.any(Function));
    const listener = mockOn.mock.calls.at(-1)?.[1] as (event: unknown, settings: unknown) => void;
    const settings = { appearance: { schemaVersion: 2, bundleId: "forest" } };
    listener({}, settings);
    expect(handler).toHaveBeenCalledWith(settings);

    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith("ave:settings:updated", listener);
  });
  it("exposes only validated subscription runtime status invalidations through preload", async () => {
    const api = await loadAveApi();
    const handler = vi.fn();
    const subscribe = api["onSubscriptionRuntimeStatusUpdated"] as (cb: (event: unknown) => void) => () => void;
    const unsubscribe = subscribe(handler);

    expect(mockOn).toHaveBeenCalledWith("ave:settings:subscription:status-updated", expect.any(Function));
    const listener = mockOn.mock.calls.at(-1)?.[1] as (event: unknown, payload: unknown) => void;
    const validEvent = { provider: "codex", revision: 7 };
    listener({}, validEvent);
    listener({}, { provider: "codex", revision: 8, verificationUrl: "https://example.test/secret" });
    listener({}, { provider: "not-a-provider", revision: 9 });
    listener({}, { provider: "codex", revision: 0 });
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(validEvent);

    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith("ave:settings:subscription:status-updated", listener);
  });

  it.each([
    ["subscriptionRuntimeStatus", "ave:settings:subscription:status", ["codex"]],
    ["subscriptionChooseRuntime", "ave:settings:subscription:choose-runtime", ["kimi-code"]],
    ["subscriptionForgetRuntime", "ave:settings:subscription:forget-runtime", ["kimi-code"]],
    ["subscriptionVerifyRuntime", "ave:settings:subscription:verify", ["codex"]],
    ["subscriptionStartLogin", "ave:settings:subscription:start-login", ["codex", "browser"]],
    ["subscriptionOpenLoginBrowser", "ave:settings:subscription:open-login-browser", ["kimi-code"]],
    ["subscriptionCancelLogin", "ave:settings:subscription:cancel-login", ["codex"]],
    ["subscriptionAcknowledgeNotice", "ave:settings:subscription:acknowledge-notice", ["chatgpt-plan"]],
    ["subscriptionLogout", "ave:settings:subscription:logout", ["codex"]],
    ["subscriptionListModels", "ave:settings:subscription:list-models", ["codex"]],
    ["subscriptionUseForChat", "ave:settings:subscription:use-for-chat", ["codex", "gpt-5"]],
    ["subscriptionUseApiForChat", "ave:settings:subscription:use-api-for-chat", []],
  ])("exposes %s through the common subscription bridge", async (apiKey, channel, args) => {
    const api = await loadAveApi();
    const action = api[apiKey];

    expect(typeof action).toBe("function");
    await (action as (...values: unknown[]) => Promise<unknown>)(...args);

    expect(mockInvoke).toHaveBeenCalledWith(channel, ...args);
  });

  it("forwards queue correlation and session identity without minting keyboard authority", async () => {
    const api = await loadAveApi();
    const chatSend = api.chatSend as (...args: unknown[]) => Promise<unknown>;
    await chatSend("queued", undefined, "queue-auto", undefined, undefined, { sendRequestId: "queued-request", expectedSessionId: "session-for-draft" });
    expect(mockInvoke).toHaveBeenCalledWith("ave:chat:send", expect.objectContaining({
      input: "queued", inputOrigin: "queue-auto", sendRequestId: "queued-request", expectedSessionId: "session-for-draft",
    }), "main");
    expect(mockInvoke.mock.calls[0]?.[1]).not.toHaveProperty("userActivation");
  });

  it("does not trust renderer-minted chat userActivation flags", async () => {
    const api = await loadAveApi();
    const chatSend = api["chatSend"] as (
      input: string,
      attachments: unknown[] | undefined,
      inputOrigin: string,
      userIntent?: unknown,
    ) => Promise<unknown>;

    await chatSend("hello", undefined, "user-keyboard", {
      inputOrigin: "user-keyboard",
      userActivation: true,
    });

    expect(mockInvoke).toHaveBeenCalledWith("ave:chat:send", expect.objectContaining({
      input: "hello",
      inputOrigin: "user-keyboard",
      userActivation: false,
    }), "main");
  });

  it("does not trust renderer-minted plugin userAction flags", async () => {
    const api = await loadAveApi();
    const callPluginMethod = api["callPluginMethod"] as (
      method: string,
      payload?: unknown,
      options?: { userAction?: boolean },
    ) => Promise<unknown>;

    await callPluginMethod("sample_ui_action", { id: 1 }, { userAction: true });

    expect(mockInvoke).toHaveBeenCalledWith("ave:plugins:call", "sample_ui_action", { id: 1 }, {
      userAction: false,
    });
  });

  it("forwards plugin userAction only during active browser user activation", async () => {
    mockUserActivation.isActive = true;
    const api = await loadAveApi();
    const callPluginMethod = api["callPluginMethod"] as (
      method: string,
      payload?: unknown,
      options?: { userAction?: boolean },
    ) => Promise<unknown>;

    await callPluginMethod("sample_ui_action", undefined, { userAction: true });

    expect(mockInvoke).toHaveBeenCalledWith("ave:plugins:call", "sample_ui_action", undefined, {
      userAction: true,
    });
  });

  it("forwards the opaque operation grant token on plugin calls", async () => {
    const api = await loadAveApi();
    const callPluginMethod = api["callPluginMethod"] as (
      method: string,
      payload?: unknown,
      options?: { operationGrantToken?: string },
    ) => Promise<unknown>;

    await callPluginMethod(
      "checkin_write",
      { operation: "clock_in" },
      { operationGrantToken: "grant-once" },
    );

    expect(mockInvoke).toHaveBeenCalledWith(
      "ave:plugins:call",
      "checkin_write",
      { operation: "clock_in" },
      { userAction: false, operationGrantToken: "grant-once" },
    );
  });

  it("forwards only the server id for remote authentication", async () => {
    const mcp = (await loadAveNamespace())["mcp"] as { authenticate(id: string): Promise<unknown> };
    mockInvoke.mockResolvedValueOnce({ connected: false, errorCode: "mcp-auth-required" });
    await expect(mcp.authenticate("remote-a")).resolves.toEqual({ connected: false, errorCode: "mcp-auth-required" });
    expect(mockInvoke).toHaveBeenCalledWith("ave:mcp:authenticate", "remote-a");
  });

  it("pins MCP app resource and tool calls to the supplied generation", async () => {
    const mcp = (await loadAveNamespace())["mcp"] as {
      readUiResource(
        serverId: string,
        uri: string,
        generationId?: string,
      ): Promise<unknown>;
      callTool(
        serverId: string,
        name: string,
        args: Record<string, unknown>,
        generationId?: string,
      ): Promise<unknown>;
    };

    await mcp.readUiResource("plugin:sampleportal:mcp:work", "ui://checkin", "generation-a");
    await mcp.callTool(
      "plugin:sampleportal:mcp:work",
      "checkin_read",
      { operation: "today" },
      "generation-a",
    );

    expect(mockInvoke).toHaveBeenCalledWith(
      "ave:mcp:ui-resource",
      "plugin:sampleportal:mcp:work",
      "ui://checkin",
      "generation-a",
    );
    expect(mockInvoke).toHaveBeenCalledWith(
      "ave:mcp:call-tool",
      "plugin:sampleportal:mcp:work",
      "checkin_read",
      { operation: "today" },
      "generation-a",
    );
  });

  it("consumes captured chat user-intent tokens exactly once", async () => {
    mockUserActivation.isActive = true;
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => unknown;
    const chatSend = api["chatSend"] as (
      input: string,
      attachments: unknown[] | undefined,
      inputOrigin: string,
      userIntent?: unknown,
    ) => Promise<unknown>;
    const token = capture();

    await chatSend("first", undefined, "user-keyboard", token);
    mockUserActivation.isActive = false;
    await chatSend("second", undefined, "user-keyboard", token);

    // A required group id prevents turns from losing their originating tile.
    expect(mockInvoke).toHaveBeenNthCalledWith(1, "ave:chat:send", expect.objectContaining({
      input: "first",
      userActivation: true,
    }), "main");
    expect(mockInvoke).toHaveBeenNthCalledWith(2, "ave:chat:send", expect.objectContaining({
      input: "second",
      userActivation: false,
    }), "main");
  });

  it("forwards workflow starts and confirmations without sampled activation when no action was captured", async () => {
    const api = await loadAveApi();
    const run = api.runWorkBoardItem as AveApi["runWorkBoardItem"];
    const confirmTemplate = api.confirmWorkflowTemplate as AveApi["confirmWorkflowTemplate"];
    const options = { template: { templateId: "report", version: 2, graphHash: "a".repeat(64) } };
    const review = { expectedGraphHash: options.template.graphHash, expectedDraftRevision: "draft" };
    mockUserActivation.isActive = true;
    try {
      await run(8, options);
      expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.run, 8, options);
      await confirmTemplate("report", review);
      expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.templateConfirm, "report", review);
    } finally {
      mockUserActivation.isActive = false;
    }
  });

  it("forwards live steer without requiring browser activation or a preload token", async () => {
    const api = await loadAveApi();
    const steer = api.steerWorkBoardRun as AveApi["steerWorkBoardRun"];
    mockUserActivation.isActive = false;
    await steer?.(8, "review the edge cases");
    expect(mockInvoke).toHaveBeenLastCalledWith(WORK_BOARD.steerRun, 8, "review the edge cases");
  });

  it("consumes an explicit app interrupt gesture without changing its provenance", async () => {
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => unknown;
    const chatSend = api["chatSend"] as (input: string, attachments: undefined, origin: string, intent?: unknown, persona?: undefined, options?: { interrupt: boolean }) => Promise<unknown>;
    mockUserActivation.isActive = true;
    const token = capture();
    await chatSend("app text", undefined, "app-emitted", token, undefined, { interrupt: true });
    expect(mockInvoke.mock.calls.at(-1)![1]).toMatchObject({ inputOrigin: "app-emitted", interrupt: true, userActivation: true });
    await chatSend("replayed", undefined, "app-emitted", token, undefined, { interrupt: true });
    expect(mockInvoke.mock.calls.at(-1)![1]).toMatchObject({ inputOrigin: "app-emitted", userActivation: false });
    await chatSend("ordinary app send", undefined, "app-emitted", capture());
    expect(mockInvoke.mock.calls.at(-1)![1]).not.toHaveProperty("userActivation");
  });

  it("never lets lingering activation rescue a missing, replayed, forged or expired chat send intent", async () => {
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => unknown;
    const chatSend = api["chatSend"] as (input: string, attachments: unknown[] | undefined, inputOrigin: string, userIntent?: unknown) => Promise<unknown>;
    const activation = () => (mockInvoke.mock.calls.at(-1)![1] as { userActivation?: boolean }).userActivation;
    mockUserActivation.isActive = true;
    const token = capture();
    await chatSend("first", undefined, "user-keyboard", token);
    expect(activation()).toBe(true);
    await chatSend("replayed", undefined, "user-keyboard", token);
    expect(activation()).toBe(false);
    await chatSend("forged", undefined, "user-keyboard", { inputOrigin: "user-keyboard", token: "not-minted" });
    expect(activation()).toBe(false);
    await chatSend("missing", undefined, "user-keyboard");
    expect(activation()).toBe(false);
    vi.useFakeTimers();
    try {
      const stale = capture();
      vi.advanceTimersByTime(5_001);
      await chatSend("late", undefined, "user-keyboard", stale);
      expect(activation()).toBe(false);
    } finally {
      vi.useRealTimers();
      mockUserActivation.isActive = false;
    }
  });

  it("marks a chat guide as the user's own words only with a fresh, unused composer intent", async () => {
    const api = await loadAveApi();
    const capture = api["captureUserKeyboardIntent"] as () => unknown;
    const chatGuide = api["chatGuide"] as (input: string, userIntent?: unknown) => Promise<unknown>;
    const intentOf = (call: number) => mockInvoke.mock.calls[call]![3];

    // No gesture at all (a queue flush at a round boundary), even while the browser still reports activation.
    mockUserActivation.isActive = true;
    await chatGuide("flushed");
    expect(mockInvoke.mock.calls[0]!.slice(0, 3)).toEqual(["ave:chat:guide", "flushed", "main"]);
    expect(intentOf(0)).toEqual({ inputOrigin: "user-keyboard", userActivation: false });

    // A renderer-minted claim is not an intent.
    mockUserActivation.isActive = false;
    await chatGuide("forged", { inputOrigin: "user-keyboard", userActivation: true });
    expect(intentOf(1)).toEqual({ inputOrigin: "user-keyboard", userActivation: false });

    // A real composer gesture: captured during the key handler, consumed once. Activation lingers after the gesture, and it rescues neither
    // the replayed token nor a forged one.
    mockUserActivation.isActive = true;
    const token = capture();
    await chatGuide("typed", token);
    expect(intentOf(2)).toEqual({ inputOrigin: "user-keyboard", userActivation: true });
    await chatGuide("replayed", token);
    expect(intentOf(3)).toEqual({ inputOrigin: "user-keyboard", userActivation: false });
    await chatGuide("forged token", { inputOrigin: "user-keyboard", token: "not-minted" });
    expect(mockInvoke.mock.calls.at(-1)![3]).toEqual({ inputOrigin: "user-keyboard", userActivation: false });
    mockUserActivation.isActive = false;

    // An expired intent confers nothing.
    vi.useFakeTimers();
    try {
      mockUserActivation.isActive = true;
      const stale = capture();
      mockUserActivation.isActive = false;
      vi.advanceTimersByTime(5_001);
      mockUserActivation.isActive = true;
      await chatGuide("late", stale);
      expect(mockInvoke.mock.calls.at(-1)![3]).toEqual({ inputOrigin: "user-keyboard", userActivation: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes renderer env flags including debugStream", async () => {
    const ave = await loadAveNamespace();
    const env = ave["env"] as Record<string, unknown>;

    expect(env).toMatchObject({
      isDev: false,
      isE2E: false,
      enableDevConsole: false,
      debugStream: false,
    });
  });

  it("reflects AVE_E2E in the preload bridge", async () => {
    process.env.AVE_E2E = "1";
    const ave = await loadAveNamespace();
    const env = ave["env"] as Record<string, unknown>;

    expect(env["isE2E"]).toBe(true);
    expect(env["debugStream"]).toBe(false);
  });

  it("does not treat AVE_E2E as dev mode by itself", async () => {
    process.env.AVE_E2E = "1";
    const ave = await loadAveNamespace();
    const env = ave["env"] as Record<string, unknown>;

    expect(env["isDev"]).toBe(false);
    expect(env["isE2E"]).toBe(true);
  });

  it("reflects VITE_DEBUG_STREAM in the preload bridge", async () => {
    process.env.VITE_DEBUG_STREAM = "1";
    const ave = await loadAveNamespace();
    const env = ave["env"] as Record<string, unknown>;

    expect(env["debugStream"]).toBe(true);
  });

  it("keeps debugStream separate from the dev console flag", async () => {
    process.env.AVE_DEV = "1";
    process.env.AVE_DEV_CONSOLE = "1";
    const ave = await loadAveNamespace();
    const env = ave["env"] as Record<string, unknown>;

    expect(env["enableDevConsole"]).toBe(true);
    expect(env["debugStream"]).toBe(false);
  });

  it("reflects AVE_DEBUG_STREAM in the preload bridge", async () => {
    process.env.AVE_DEV = "1";
    process.env.AVE_DEV_CONSOLE = "1";
    process.env.AVE_DEBUG_STREAM = "1";
    const ave = await loadAveNamespace();
    const env = ave["env"] as Record<string, unknown>;

    expect(env["debugStream"]).toBe(true);
  });

  it("exposes memoryGetIndex and invokes the memory index IPC channel", async () => {
    const api = await loadAveApi();

    expect(typeof api["memoryGetIndex"]).toBe("function");
    expect(api["memoryUpdateIndex"]).toBeUndefined();
    await (api["memoryGetIndex"] as () => Promise<unknown>)();

    expect(mockInvoke).toHaveBeenCalledWith("ave:memory:index:get");
  });

  it("bridges memory detail with optional project scope and preserves typed results", async () => {
    const api = await loadAveApi();
    const id = "11111111-1111-4111-8111-111111111111";
    const project = { projectRoot: "/workspace/project", projectName: "project" };
    const detail = { ok: false, error: "not-found" } as const;
    mockInvoke.mockResolvedValue(detail);
    const getDetail = api["memoryGetDetail"] as AveApi["memoryGetDetail"];
    expect(await getDetail(id, project)).toEqual(detail);
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.memory.detailGet, id, project);
    await getDetail(id);
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.memory.detailGet, id);
  });

  it("bridges batched memory summaries with optional project scope", async () => {
    const api = await loadAveApi();
    const project = { projectRoot: "/workspace/project", projectName: "project" };
    const summaries = { ok: false, error: "read-failed" } as const;
    mockInvoke.mockResolvedValue(summaries);
    const getSummaries = api["memoryGetSummaries"] as AveApi["memoryGetSummaries"];
    expect(await getSummaries(project)).toEqual(summaries);
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.memory.summariesGet, project);
    await getSummaries();
    expect(mockInvoke).toHaveBeenLastCalledWith(CHANNELS.memory.summariesGet);
  });

  it("bridges memory deletion with optional project scope and exposes no candidate or direct-save bridge", async () => {
    const api = await loadAveApi();
    const project = { projectRoot: "/workspace/project", projectName: "project" };

    await (api["memoryDeleteEntry"] as (filename: string, opts?: typeof project) => Promise<unknown>)("note.md", project);

    expect(mockInvoke).toHaveBeenCalledWith("ave:memory:entries:delete", "note.md", project);
    for (const removed of ["memoryListCandidates", "memoryActivateCandidate", "memoryDeleteCandidate", "memorySaveEntry"]) {
      expect(api[removed]).toBeUndefined();
    }
  });

  it("bridges memory undo and passes on only well-formed save notices", async () => {
    const api = await loadAveApi();
    await (api["memoryUndo"] as (token: string) => Promise<unknown>)("11111111-2222-4333-8444-555555555555");
    expect(mockInvoke).toHaveBeenCalledWith("ave:memory:undo", "11111111-2222-4333-8444-555555555555");

    const handler = vi.fn();
    const unsubscribe = (api["onMemorySaveResult"] as (h: (event: unknown) => void) => () => void)(handler);
    const listener = mockOn.mock.calls.findLast(([channel]) => channel === CHANNELS.memory.saveResult)?.[1] as
      (event: unknown, payload: unknown) => void;
    const good = { sessionId: "s", result: { status: "skipped", reason: "credential" } };
    listener({}, good);
    listener({}, { sessionId: "s", result: { status: "saved", op: "promoted" } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(good);
    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith(CHANNELS.memory.saveResult, listener);
  });

  it.each([
    ["memoryGetAgentsMd", "ave:memory:agents-md:get"],
    ["memoryUpdateIndexSections", "ave:memory:index:sections:update", { urgentMemory: "Keep this." }],
    ["memoryGetUserPrefs", "ave:memory:user-prefs:get"],
    ["memoryUpdateUserPrefs", "ave:memory:user-prefs:update", "# Preferences"],
    ["memoryRefreshUserPrefs", "ave:memory:user-prefs:refresh"],
    ["memoryRefreshLongTerm", "ave:memory:long-term:refresh"],
  ])("exposes %s and invokes %s", async (apiKey, channel, payload) => {
    const api = await loadAveApi();

    expect(typeof api[apiKey]).toBe("function");
    await (api[apiKey] as (value?: string) => Promise<unknown>)(payload);

    if (payload === undefined) {
      expect(mockInvoke).toHaveBeenCalledWith(channel);
    } else {
      expect(mockInvoke).toHaveBeenCalledWith(channel, payload);
    }
  });

  it("passes the home instructions baseline and draft to the save channel", async () => {
    const api = await loadAveApi();
    const baseline = "a".repeat(64);
    await (api.memoryUpdateAgentsMd as (baseline: string, content: string) => Promise<unknown>)(baseline, "# Agents");

    expect(mockInvoke).toHaveBeenCalledWith("ave:memory:agents-md:update", baseline, "# Agents");
  });

  it("exposes memoryUpdateIndexIfUnchanged with expected and next content", async () => {
    const api = await loadAveApi();

    expect(typeof api["memoryUpdateIndexIfUnchanged"]).toBe("function");
    await (api["memoryUpdateIndexIfUnchanged"] as (expected: string, next: string) => Promise<unknown>)("# Old", "# New");

    expect(mockInvoke).toHaveBeenCalledWith("ave:memory:index:update-if-unchanged", "# Old", "# New");
  });
});

describe("preload — per-tile chat push filtering", () => {
  beforeEach(() => {
    vi.resetModules();
    exposed.clear();
    mockOn.mockClear();
    mockRemoveListener.mockClear();
  });

  async function subscribeOn(
    channel: string,
    subscribe: (surface: Record<string, unknown>) => () => void,
    chatGroupId?: string,
  ): Promise<{ listener: (event: unknown, payload: unknown) => void; unsubscribe: () => void }> {
    const { buildPublicSurface } = await import("../preload/public-surface.js");
    const root = buildPublicSurface() as Record<string, unknown>;
    const surface = chatGroupId === undefined
      ? root
      : (root["chatGroup"] as (id: string) => Record<string, unknown>)(chatGroupId);
    const unsubscribe = subscribe(surface);
    const call = mockOn.mock.calls.findLast((entry) => entry[0] === channel);
    return { listener: call?.[1] as (event: unknown, payload: unknown) => void, unsubscribe };
  }

  // Fallback banners and token streams must use the same tile filter.
  it.each([
    ["ave:chat:stream", "onChatStream"],
    ["ave:chat:fallback", "onChatFallback"],
  ])("%s reaches only the group it is addressed to", async (channel, apiKey) => {
    const handler = vi.fn();
    const { listener, unsubscribe } = await subscribeOn(
      channel,
      (surface) => (surface[apiKey] as (cb: (payload: unknown) => void) => () => void)(handler),
      "group-2",
    );

    const mine = { from: "a", to: "b", chatGroupId: "group-2" };
    listener({}, mine);
    listener({}, { from: "a", to: "b", chatGroupId: "group-3" });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(mine);

    unsubscribe();
    expect(mockRemoveListener).toHaveBeenCalledWith(channel, listener);
  });

  // Unlabelled frames are producer errors; broadcasting them would leak conversations across tiles.
  it.each([
    ["ave:chat:stream", "onChatStream"],
    ["ave:chat:fallback", "onChatFallback"],
  ])("%s with no group label reaches no surface at all", async (channel, apiKey) => {
    const handler = vi.fn();
    const { listener } = await subscribeOn(
      channel,
      (surface) => (surface[apiKey] as (cb: (payload: unknown) => void) => () => void)(handler),
      "group-2",
    );

    listener({}, { from: "a", to: "b" });
    listener({}, { from: "a", to: "b", chatGroupId: null });
    listener({}, { from: "a", to: "b", chatGroupId: 2 });

    expect(handler).not.toHaveBeenCalled();
  });

  // The window surface receives only frames addressed to main.
  it.each([
    ["ave:chat:stream", "onChatStream"],
    ["ave:chat:fallback", "onChatFallback"],
  ])("%s reaches the root surface only when addressed to the primary tile", async (channel, apiKey) => {
    const handler = vi.fn();
    const { listener } = await subscribeOn(
      channel,
      (surface) => (surface[apiKey] as (cb: (payload: unknown) => void) => () => void)(handler),
    );

    const mine = { from: "a", to: "b", chatGroupId: MAIN_CHAT_GROUP_ID };
    listener({}, mine);
    listener({}, { from: "a", to: "b", chatGroupId: "group-2" });
    listener({}, { from: "a", to: "b" });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(mine);
  });
});


describe("conditional work board preload bridge", () => {
  it("forwards the displayed revision on every lifecycle mutation", async () => {
    vi.resetModules();
    const api = await loadAveApi() as unknown as AveApi;
    mockInvoke.mockClear();
    const revision = "a".repeat(64);
    await api.transitionWorkBoardItem(7, "in_progress", revision);
    await api.completeWorkBoardItem(7, revision);
    await api.reopenWorkBoardItem(7, revision);
    expect(mockInvoke).toHaveBeenCalledWith("ave:work-board:transition", 7, "in_progress", revision);
    expect(mockInvoke).toHaveBeenCalledWith("ave:work-board:complete", 7, revision);
    expect(mockInvoke).toHaveBeenCalledWith("ave:work-board:reopen", 7, revision);
  });
});
