import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent } from "electron";
import type { ChatStreamEvent } from "../../../lib/chat-stream-state.js";
import {
  MCP_RESOURCE_ATTACHMENTS_PER_TURN,
  MCP_RESOURCE_FENCE_OPEN,
} from "../../../shared/mcp-resource-bounds.js";

// Use a decodable PNG because normalization checks the bytes.
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
}));

const sent: Array<{ target: unknown; channel: string; payload: unknown }> = [];
vi.mock("../../safe-send.js", () => ({
  sendToWebContents: vi.fn((target: unknown, channel: string, payload: unknown) => {
    sent.push({ target, channel, payload });
  }),
}));

vi.mock("../../../main/app-state.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../main/app-state.js")>();
  const windows = new Map<number, unknown>();
  return {
    ...original,
    mainWindowForContents: vi.fn((contents: { id?: number }) => {
      if (contents?.id !== 1 && contents?.id !== 2) return null;
      const id = contents.id === 1 ? 7 : 8;
      const window = { id, webContents: contents, isDestroyed: () => false };
      windows.set(id, window);
      return window;
    }),
    getMainWindows: () => [...windows.values()],
    setSideChatOwnerContents: vi.fn(original.setSideChatOwnerContents),
  };
});

import { registerSideChatHandlers } from "../sidechat.js";
import { setSideChatOwnerContents } from "../../../main/app-state.js";
import { approvalSurfaceRegistry, updateApprovalSurface } from "../../../permissions/approval-surface-registry.js";
import { ApprovalGate, type ApprovalRequest } from "../../../permissions/approval-gate.js";
import { browserTabRegistry } from "../../../main/browser/browser-tab-registry.js";
const terminalOwners = new Map<string, number>();
vi.mock("../../../main/terminal/pty-manager.js", () => ({
  terminalTabOwnerWindow: (tabId: string) => terminalOwners.get(tabId),
}));
import { CHANNELS } from "../../../contract/app-contract.js";
import type { ConversationInputCommand, ConversationInputReply } from "../../../shared/conversation-input-command.js";
import { deferred } from "../../../__tests__/test-helpers.js";
import * as shellTasks from "../../../tools/shell-tools.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaneHostTerminalLoop } from "../../../engine/__tests__/support/pane-host-terminal-loop.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "../../../engine/__tests__/support/conversation-loop-fixtures.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../../../engine/llm/types.js";
import { userContentText } from "../../../engine/llm/types.js";
import { runWithToolExecutionCwd } from "../../../tools/execution-context.js";
import { __resetTerminalBlocksForTest } from "../../../main/terminal/terminal-blocks.js";
import { USER_KEYBOARD_REQUIRED } from "../../../shared/chat-origin.js";
import { metadataIfReadable, SessionMetadataUnreadableError, type SessionMetadataRead } from "../../../memory/session-metadata-read.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

function rendererContents(senderId = 1) {
  const contents = Object.assign(new EventEmitter(), {
    id: senderId,
    mainFrame: { url: "file:///index.html" },
    isDestroyed: () => false,
  });
  if (senderId === 1 || senderId === 2) testSurface(contents);
  return contents;
}

function departureWatches(contents: EventEmitter) {
  return contents.listenerCount("did-start-navigation") + contents.listenerCount("did-navigate")
    + contents.listenerCount("did-fail-provisional-load") + contents.listenerCount("render-process-gone")
    + contents.listenerCount("destroyed");
}

function ev(url?: string, senderId = 1, sender = rendererContents(senderId)): IpcMainInvokeEvent {
  return (url ? { senderFrame: url === sender.mainFrame.url ? sender.mainFrame : { url }, sender } : { sender }) as unknown as IpcMainInvokeEvent;
}

function makeSideLoop() {
  let transitioning = false;
  const loop = {
    getSessionEpoch: () => 1,
    hasActiveTurn: () => false,
    hasProvider: vi.fn(() => true),
    runTurn: vi.fn(async (_input: string, callbacks: Record<string, (...a: unknown[]) => void>) => {
      callbacks.onInputAdmitted?.();
      callbacks.onTextDelta?.("hi");
      return { route: "chat" };
    }),
    newConversation: vi.fn(),
    loadSession: vi.fn((_sessionId: string, _lease?: object): boolean | Promise<boolean> => true),
    getSessionId: vi.fn(() => "34fd6270-309d-4e47-878b-75c0742a6ac2"),
    getHistory: vi.fn(() => ({ getMessages: vi.fn((): unknown[] => []) })),
    listSessions: vi.fn(() => []),
    abortCurrentTurn: vi.fn(),
    isSessionTransitioning: vi.fn(() => transitioning),
    runSessionTransition: vi.fn(async (_reason: string, operation: (lease: object) => unknown) => {
      if (transitioning) throw new Error("conversation-loop:session-transition-in-progress");
      transitioning = true;
      try {
        return await operation({});
      } finally {
        transitioning = false;
      }
    }),
  };
  return loop;
}

function makeMainLoop() {
  return {
    runTurn: vi.fn(),
    abortCurrentTurn: vi.fn(),
    getSessionId: vi.fn(() => "89df5053-7dd8-4550-85c5-1a11011f7868"),
  };
}

async function updateSessionMetadata(
  this: {
    readSessionMetadataStrict(id: string): SessionMetadataRead<Record<string, unknown>>;
    saveSessionMetadata(id: string, metadata: Record<string, unknown>): Promise<void>;
  },
  id: string,
  update: (current: Record<string, unknown> | null) => Record<string, unknown> | undefined,
) {
  const next = update(metadataIfReadable(this.readSessionMetadataStrict(id)));
  if (next !== undefined) await this.saveSessionMetadata(id, next);
}

function makeSideChatStore(existing?: Record<string, unknown>) {
  return {
    sessions: {
      readSessionMetadataStrict: vi.fn((_sessionId: string): SessionMetadataRead<Record<string, unknown>> => storedMetadata(existing)),
      saveSessionMetadata: vi.fn(async (_sessionId: string, _metadata: Record<string, unknown>) => {}),
      updateSessionMetadata,
      findPaneSession: vi.fn((_tabId: string): string | undefined => undefined),
      loadSession: vi.fn((_sessionId: string): unknown[] | null => null),
      hasSessionTranscript: vi.fn((_sessionId: string) => false),
      updateSessionRowFields: vi.fn(async (_sessionId: string, _fields: Record<string, unknown>) => {}),
    },
  };
}

function makePanePool(make: () => ReturnType<typeof makeSideLoop> = makeSideLoop) {
  const entries = new Map<string, { windowId: number; tabId: string; loop: ReturnType<typeof makeSideLoop> }>();
  const key = (windowId: number, tabId: string) => `${windowId}/${tabId}`;
  return {
    entries,
    resolve: vi.fn((windowId: number, tabId: string) => {
      const existing = entries.get(key(windowId, tabId));
      if (existing) return existing.loop;
      const loop = make();
      entries.set(key(windowId, tabId), { windowId, tabId, loop });
      return loop;
    }),
    get: (windowId: number, tabId: string) => entries.get(key(windowId, tabId))?.loop,
    release: vi.fn((windowId: number, tabId: string) => {
      const entry = entries.get(key(windowId, tabId));
      if (!entry) return undefined;
      entries.delete(key(windowId, tabId));
      entry.loop.abortCurrentTurn();
      return entry.loop;
    }),
    inWindow: (windowId: number) => [...entries.values()].filter((entry) => entry.windowId === windowId).map(({ tabId, loop }) => ({ tabId, loop })),
    holding: (sessionId: string) => [...entries.values()].find((entry) => entry.loop.getSessionId() === sessionId),
    all: () => [...entries.values()].map((entry) => entry.loop),
  };
}

function register(
  sideLoop: unknown,
  mainLoop: unknown,
  piiRedactEnabled = false,
  sideChatMemoryManager: unknown = makeSideChatStore(),
  paneChatLoops: unknown = makePanePool(),
  focusedContents: unknown = {},
  approvalGate?: ApprovalGate,
) {
  const deps = {
    conversationLoop: mainLoop,
    sideChatConversationLoop: sideLoop,
    paneChatLoops,
    sideChatMemoryManager,
    approvalGate,
    getMainWindow: () => ({ webContents: focusedContents }),
    settingsService: {
      get: vi.fn((key: string) => (key === "privacy" ? { piiRedactEnabled } : undefined)),
    },
  };
  registerSideChatHandlers(deps as never);
  return { sideChatMemoryManager };
}

withSourceHostResources();
beforeEach(() => {
  handlers.clear();
  sent.length = 0;
});

describe("side-chat IPC domain", () => {
  it("keeps rail stream frames in the requesting window when another window is focused", async () => {
    const side = makeSideLoop();
    const requester = rendererContents(1);
    const focused = rendererContents(2);
    register(side, makeMainLoop(), false, makeSideChatStore(), makePanePool(), focused);

    await expect(handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1, requester), {
      input: "respond here", sendRequestId: "requesting-window-turn",
    })).resolves.toMatchObject({ ok: true });

    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((frame) => frame.target === requester)).toBe(true);
    expect(sent.some((frame) => frame.target === focused)).toBe(false);
    expect(sent.map(({ payload }) => (payload as { type: string }).type)).toContain("text_delta");
  });

  it.each(["rail", "pane"] as const)("registers the %s owner before a real approval gate receives its first tool request", async (surfaceKind) => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const foreign = Object.assign(rendererContents(2), { send: vi.fn() });
    const side = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("c9b54bd9-5a48-4d07-b41a-8b9756d23fc7");
    const pool = makePanePool(() => pane);
    const loop = surfaceKind === "rail" ? side : pane;
    const gate = new ApprovalGate(approvalSurfaceRegistry.resolve);
    const afterConsent = vi.fn();
    loop.runTurn.mockImplementationOnce(async () => {
      expect(approvalSurfaceRegistry.resolve(loop.getSessionId())).toBe(testSurface(owner));
      const decision = await gate.requestAndWait({
        id: `first-${surfaceKind}`, sessionId: loop.getSessionId(), category: "tool", toolCategory: "write",
        toolName: "write_file", args: { path: "/workspace/project/action.txt" },
        reason: "write needs approval", source: "builtin", createdAt: Date.now(),
      });
      expect(decision.choice).toBe("allow-once");
      afterConsent();
      return { route: "chat" };
    });
    register(side, makeMainLoop(), false, makeSideChatStore(), pool);
    const turn = handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1, owner), {
      input: "write it", ...(surfaceKind === "pane" ? { surface: { kind: "terminal", tabId: "terminal:1" } } : {}),
    });
    try {
      await vi.waitFor(() => expect(owner.send).toHaveBeenCalledWith("ave:approval:request", expect.any(Object)));
      const card = owner.send.mock.calls.find(([channel]) => channel === "ave:approval:request")![1] as ApprovalRequest;
      const response = { requestId: card.id, choice: "allow-once" as const, nonce: card.nonce, hmac: card.hmac };
      expect(gate.listPendingRendererRequests(testSurface(foreign))).toEqual([]);
      expect(gate.resolveFromDesktopRenderer(card.id, response, testSurface(foreign))).toBeNull();
      expect(afterConsent).not.toHaveBeenCalled();
      expect(gate.resolveFromDesktopRenderer(card.id, response, testSurface(owner))).toMatchObject({ choice: "allow-once" });
      await expect(turn).resolves.toMatchObject({ ok: true });
      expect(afterConsent).toHaveBeenCalledOnce();
    } finally {
      gate.disposeAll();
      await turn;
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });

  it.each(["subframe", "unregistered window"] as const)("rejects %s attempts to replace a rail approval owner", async (source) => {
    const side = makeSideLoop();
    const owner = rendererContents();
    register(side, makeMainLoop());
    await handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1, owner), { input: "first", typedAddresses: ["localhost 3000"] });
    expect((side.runTurn.mock.calls[0] as unknown[])[3]).toMatchObject({ typedAddresses: ["localhost 3000"] });
    const event = source === "subframe"
      ? { sender: owner, senderFrame: { url: "file:///index.html" } }
      : ev("file:///index.html", 9);
    await expect(handlers.get(CHANNELS.sidechat.send)!(event, { input: "take ownership" }))
      .resolves.toEqual({ ok: false, error: "unauthorized-frame" });
    expect(approvalSurfaceRegistry.resolve(side.getSessionId())).toBe(testSurface(owner));
    expect(side.runTurn).toHaveBeenCalledOnce();
  });

  it.each(["new", "load"] as const)("registers the window accepting an explicit rail %s before the next turn", async (operation) => {
    const side = makeSideLoop();
    const first = rendererContents();
    const next = rendererContents(2);
    register(side, makeMainLoop());
    await handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1, first), { input: "first" });
    expect(approvalSurfaceRegistry.resolve(side.getSessionId())).toBe(testSurface(first));
    const channel = operation === "new" ? CHANNELS.sidechat.new : CHANNELS.sidechat.load;
    await expect(handlers.get(channel)!(ev("file:///index.html", 2, next), side.getSessionId()))
      .resolves.toMatchObject({ ok: true });
    expect(approvalSurfaceRegistry.resolve(side.getSessionId())).toBe(testSurface(next));
  });

  it("announces its current session before the first pending turn can publish tool events", async () => {
    const pending = deferred<{ route: string }>();
    const side = makeSideLoop();
    const main = makeMainLoop();
    side.runTurn.mockImplementation(async (_input, callbacks) => {
      callbacks.onToolStart?.("read_file", {}, { groupId: "tools", toolUseId: "tool-1", displayOrder: 0 });
      return pending.promise;
    });
    register(side, main);
    const turn = handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html"), {
      input: "first turn", originSessionId: main.getSessionId(),
      sendRequestId: "side-request",
    });
    try {
      await vi.waitFor(() => expect(sent.map(({ payload }) => payload)).toMatchObject([
        { type: "user_message", sessionId: side.getSessionId(), streamId: 1, sendRequestId: "side-request" },
        { type: "tool_start", streamId: 1 },
      ]));
      expect(side.getSessionId()).not.toBe(main.getSessionId());
    } finally {
      pending.resolve({ route: "chat" });
      await turn;
    }
  });

  it.each([null, 42, {}, [], "", " ", "x".repeat(257)])("refuses an invalid side-chat send correlation %j before starting a turn", async (sendRequestId) => {
    const side = makeSideLoop();
    register(side, makeMainLoop());
    const result = await handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html"), { input: "hello", sendRequestId });
    expect(result).toEqual({ ok: false, error: "invalid-input" });
    expect(side.runTurn).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("send drives the side loop and streams to ave:sidechat:stream (never chat.stream)", async () => {
    const side = makeSideLoop();
    const main = makeMainLoop();
    register(side, main);
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const result = await handler(ev("file:///index.html"), { input: "hello" });

    expect(result).toMatchObject({ ok: true });
    expect(side.runTurn).toHaveBeenCalledTimes(1);
    expect(main.runTurn).not.toHaveBeenCalled();
    expect(sent.length).toBeGreaterThan(0);
    for (const frame of sent) {
      expect(frame.channel).toBe(CHANNELS.sidechat.stream);
      expect(frame.channel).not.toBe(CHANNELS.chat.stream);
    }
  });

  // Side-chat send sites must apply the same PII policy as main chat.
  it("redacts side-chat input before it reaches the loop when PII redaction is on", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop(), true);
    const handler = handlers.get(CHANNELS.sidechat.send)!;

    await handler(ev("file:///index.html"), { input: "email me at alice@example.com" });

    expect(side.runTurn).toHaveBeenCalledTimes(1);
    const forwarded = side.runTurn.mock.calls[0]![0] as string;
    expect(forwarded).not.toContain("alice@example.com");
  });

  it("forwards side-chat input verbatim when PII redaction is off", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop(), false);
    const handler = handlers.get(CHANNELS.sidechat.send)!;

    await handler(ev("file:///index.html"), { input: "email me at alice@example.com" });

    const forwarded = side.runTurn.mock.calls[0]![0] as string;
    expect(forwarded).toBe("email me at alice@example.com");
  });
  // Enforce attachment limits at turn entry because side-chat bypasses the main send parser.
  it("enforces the resource-attachment bound on the side loop too", async () => {
    const side = makeSideLoop();
    const main = makeMainLoop();
    register(side, main);
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const fence = (i: number) =>
      `${MCP_RESOURCE_FENCE_OPEN} server="s" uri="file:///f${i}">\nB${i}\n</mcp-resource>`;

    const result = await handler(ev("file:///index.html"), {
      input: "compare these",
      attachments: Array.from({ length: MCP_RESOURCE_ATTACHMENTS_PER_TURN + 1 }, (_, i) => ({
        type: "text",
        text: fence(i),
      })),
    });

    expect(result).toMatchObject({ ok: false, error: "too-many-resource-attachments" });
    expect(side.runTurn).not.toHaveBeenCalled();
  });

  it("a finished cancellation request leaves both loops untouched", async () => {
    const side = makeSideLoop();
    const main = makeMainLoop();
    register(side, main);
    const handler = handlers.get(CHANNELS.sidechat.abort)!;
    const result = await handler(ev("file:///index.html"), { sendRequestId: "finished-request" });
    expect(result).toEqual({ ok: true });
    expect(side.abortCurrentTurn).not.toHaveBeenCalled();
    expect(main.abortCurrentTurn).not.toHaveBeenCalled();
  });

  it.each(["missing-payload", "peer-renderer"] as const)("does not cancel an accepted turn from %s", async (scope) => {
    const turn = deferred<{ route: string }>();
    const side = makeSideLoop();
    side.runTurn.mockReturnValueOnce(turn.promise);
    register(side, makeMainLoop());
    const pending = handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1), {
      input: "Own request", sendRequestId: "own-request",
    });
    let cancellation: unknown;
    try {
      cancellation = scope === "missing-payload"
        ? handlers.get(CHANNELS.sidechat.abort)!(ev("file:///index.html", 1))
        : handlers.get(CHANNELS.sidechat.abort)!(ev("file:///index.html", 2), { sendRequestId: "own-request" });
      expect(side.abortCurrentTurn).not.toHaveBeenCalled();
      await expect(cancellation).resolves.toEqual(scope === "missing-payload"
        ? { ok: false, error: "invalid-send-request-id" } : { ok: true });
    } finally {
      turn.resolve({ route: "chat" });
      await Promise.all([pending, cancellation]);
    }
  });

  it.each((["new", "load"] as const).flatMap((pendingTransition) =>
    (["send", "new", "load"] as const).map((attempt) => ({ pendingTransition, attempt })),
  ))("refuses $attempt while a $pendingTransition session transition is pending", async ({ pendingTransition, attempt }) => {
    const completion = deferred<boolean>();
    const entered = deferred<void>();
    const side = makeSideLoop();
    if (pendingTransition === "new") side.newConversation.mockImplementationOnce(() => {
      entered.resolve(undefined); return completion.promise;
    });
    else side.loadSession.mockImplementationOnce(() => {
      entered.resolve(undefined); return completion.promise;
    });
    register(side, makeMainLoop());
    const pending = pendingTransition === "new"
      ? handlers.get(CHANNELS.sidechat.new)!(ev("file:///index.html"))
      : handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html"), side.getSessionId());
    try {
      await entered.promise;
      side.abortCurrentTurn.mockClear();
      const blocked = attempt === "send"
        ? handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html"), { input: "Blocked request", sendRequestId: "blocked-request" })
        : attempt === "new" ? handlers.get(CHANNELS.sidechat.new)!(ev("file:///index.html"))
          : handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html"), side.getSessionId());
      await expect(blocked).resolves.toMatchObject({ ok: false, error: "streaming-active" });
      expect(side.runTurn).not.toHaveBeenCalled();
      expect(side.abortCurrentTurn).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    } finally {
      completion.resolve(true);
      await pending;
    }
  });

  it("a refused request cannot abort a peer's active turn", async () => {
    const turn = deferred<{ route: string }>();
    const side = makeSideLoop();
    side.runTurn.mockReturnValueOnce(turn.promise);
    register(side, makeMainLoop());
    const send = handlers.get(CHANNELS.sidechat.send)!;
    const abort = handlers.get(CHANNELS.sidechat.abort)!;
    const peer = send(ev("file:///index.html"), { input: "Peer request", sendRequestId: "peer-request" });
    let cancellation: unknown;
    try {
      await expect(send(ev("file:///index.html"), { input: "Local request", sendRequestId: "local-request" }))
        .resolves.toMatchObject({ ok: false, error: "streaming-active" });
      cancellation = abort(ev("file:///index.html"), { sendRequestId: "local-request" });
      expect(side.abortCurrentTurn).not.toHaveBeenCalled();
      await expect(cancellation).resolves.toEqual({ ok: true });
    } finally {
      turn.resolve({ route: "chat" });
      await Promise.all([peer, cancellation]);
    }
  });

  it("the accepted request can abort its own active turn", async () => {
    const turn = deferred<{ route: string }>();
    const side = makeSideLoop();
    side.runTurn.mockReturnValueOnce(turn.promise);
    const main = makeMainLoop();
    register(side, main);
    const pending = handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html"), { input: "Own request", sendRequestId: "own-request" });
    const cancellation = handlers.get(CHANNELS.sidechat.abort)!(ev("file:///index.html"), { sendRequestId: "own-request" });
    try {
      await vi.waitFor(() => expect(side.abortCurrentTurn).toHaveBeenCalledOnce());
      expect(main.abortCurrentTurn).not.toHaveBeenCalled();
    } finally {
      turn.resolve({ route: "chat" });
      await Promise.all([pending, cancellation]);
    }
  });

  it.each([
    ["reloads", "did-navigate", []],
    ["fails to reload into an error page", "did-fail-provisional-load", [{}, -6, "ERR_FILE_NOT_FOUND", "file:///index.html", true]],
    ["crashes", "render-process-gone", [{}]],
    ["is destroyed", "destroyed", []],
  ] as const)("cancels its accepted turn when the owning renderer %s", async (_label, eventName, args) => {
    const turn = deferred<{ route: string }>();
    const side = makeSideLoop();
    side.abortCurrentTurn.mockImplementation(() => turn.resolve({ route: "chat" }));
    side.runTurn.mockReturnValueOnce(turn.promise);
    register(side, makeMainLoop());
    const owner = rendererContents(1);
    const peer = rendererContents(2);
    const initialWatches = departureWatches(owner);
    const pending = handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1, owner), {
      input: "Own request", sendRequestId: "own-request",
    });
    try {
      await vi.waitFor(() => expect(side.runTurn).toHaveBeenCalledOnce());
      // Cancelled main-frame, in-page, and subframe navigation retain the turn's owning document.
      peer.emit(eventName, ...args);
      owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      owner.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      owner.emit("did-navigate-in-page", {});
      owner.emit("did-frame-navigate", {});
      // Only a committed main-frame error page replaces ownership; aborted loads and subframe failures do not.
      owner.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", "file:///index.html", true);
      owner.emit("did-fail-provisional-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///frame.html", false);
      owner.emit("did-fail-load", {}, -3, "ERR_ABORTED", "file:///index.html", true);
      owner.emit("did-fail-load", {}, -300, "ERR_INVALID_URL", "http://[/", true);
      owner.emit("did-fail-load", {}, -354, "ERR_CONTENT_LENGTH_MISMATCH", "file:///index.html", true);
      expect(side.abortCurrentTurn).not.toHaveBeenCalled();
      owner.emit(eventName, ...args);
      expect(side.abortCurrentTurn).toHaveBeenCalledOnce();
      await pending;
      expect(departureWatches(owner)).toBe(initialWatches);
    } finally {
      turn.resolve({ route: "chat" });
      await pending;
    }
  });

  it("keeps one departure watch per accepted turn and none after a turn fails", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop());
    const owner = rendererContents(1);
    const peer = rendererContents(2);
    const send = handlers.get(CHANNELS.sidechat.send)!;
    const ownerWatches = departureWatches(owner);
    const peerWatches = departureWatches(peer);

    side.runTurn.mockRejectedValueOnce(new Error("provider failed"));
    await expect(send(ev("file:///index.html", 1, owner), { input: "fails", sendRequestId: "failed-request" }))
      .resolves.toMatchObject({ ok: false });
    expect(departureWatches(owner)).toBe(ownerWatches);
    await send(ev("file:///index.html", 1, owner), { input: "first", sendRequestId: "first-request" });
    expect(departureWatches(owner)).toBe(ownerWatches);

    const turn = deferred<{ route: string }>();
    side.runTurn.mockReturnValueOnce(turn.promise);
    const pending = send(ev("file:///index.html", 2, peer), { input: "peer", sendRequestId: "peer-request" });
    try {
      await vi.waitFor(() => expect(departureWatches(peer)).toBe(peerWatches + 4));
      owner.emit("did-navigate");
      owner.emit("destroyed");
      expect(side.abortCurrentTurn).not.toHaveBeenCalled();
    } finally {
      turn.resolve({ route: "chat" });
      await pending;
    }
    expect(departureWatches(peer)).toBe(peerWatches);
  });

  it.each([undefined, null, 17, [], {}, { sendRequestId: "" }, { sendRequestId: " " }, { sendRequestId: 17 }, { sendRequestId: "x".repeat(257) }])(
    "refuses malformed scoped abort payload %j", async (payload) => {
      const side = makeSideLoop();
      register(side, makeMainLoop());
      await expect(handlers.get(CHANNELS.sidechat.abort)!(ev("file:///index.html"), payload))
        .resolves.toEqual({ ok: false, error: "invalid-send-request-id" });
      expect(side.abortCurrentTurn).not.toHaveBeenCalled();
    },
  );

  it("new creates a fresh session on the side loop", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop());
    const handler = handlers.get(CHANNELS.sidechat.new)!;
    const result = await handler(ev("file:///index.html"));
    expect(result).toEqual({ ok: true, sessionId: "34fd6270-309d-4e47-878b-75c0742a6ac2" });
    expect(side.newConversation).toHaveBeenCalledTimes(1);
  });

  it("new aborts + awaits an in-flight turn BEFORE starting the fresh session", async () => {
    let releaseTurn!: () => void;
    const order: string[] = [];
    const side = makeSideLoop();
    side.runTurn = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseTurn = () => {
            order.push("turn-settled");
            resolve({ route: "chat" });
          };
        }),
    );
    side.abortCurrentTurn = vi.fn(() => {
      order.push("abort");
      releaseTurn?.();
    });
    side.newConversation = vi.fn(() => order.push("newConversation"));
    register(side, makeMainLoop());

    const sendHandler = handlers.get(CHANNELS.sidechat.send)!;
    const sendPromise = sendHandler(ev("file:///index.html"), { input: "long turn" });

    const newHandler = handlers.get(CHANNELS.sidechat.new)!;
    const newRequest = newHandler(ev("file:///index.html"));
    while (!side.isSessionTransitioning()) await Promise.resolve();
    const result = await newRequest;

    expect(result).toEqual({ ok: true, sessionId: "34fd6270-309d-4e47-878b-75c0742a6ac2" });
    // Abort and await the prior turn before mutating the session to prevent cross-session frames.
    expect(order).toEqual(["abort", "turn-settled", "newConversation"]);
    expect(side.abortCurrentTurn).toHaveBeenCalledTimes(1);
    await sendPromise;
  });

  it("load aborts + awaits an in-flight turn BEFORE loading the session", async () => {
    let releaseTurn!: () => void;
    const order: string[] = [];
    const side = makeSideLoop();
    side.runTurn = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseTurn = () => {
            order.push("turn-settled");
            resolve({ route: "chat" });
          };
        }),
    );
    side.abortCurrentTurn = vi.fn(() => {
      order.push("abort");
      releaseTurn?.();
    });
    side.loadSession = vi.fn(() => {
      order.push("loadSession");
      return true;
    });
    register(side, makeMainLoop());

    const sendHandler = handlers.get(CHANNELS.sidechat.send)!;
    const sendPromise = sendHandler(ev("file:///index.html"), { input: "long turn" });

    const loadHandler = handlers.get(CHANNELS.sidechat.load)!;
    const loadRequest = loadHandler(ev("file:///index.html"), "a17050c7-bb84-4fde-8554-b9ef7a678a92");
    while (!side.isSessionTransitioning()) await Promise.resolve();
    const result = await loadRequest;

    expect(result).toMatchObject({ ok: true });
    expect(order).toEqual(["abort", "turn-settled", "loadSession"]);
    await sendPromise;
  });

  it("rejects an unauthorized frame on send", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop());
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const result = await handler(ev("https://evil.example.com"), { input: "hello" });
    expect(result).toMatchObject({ ok: false, error: "unauthorized-frame" });
    expect(side.runTurn).not.toHaveBeenCalled();
  });

  it("rejects a send carrying neither text nor an attachment", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop());
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const result = await handler(ev("file:///index.html"), { input: "   " });
    expect(result).toMatchObject({ ok: false, error: "empty-text" });
    expect(side.runTurn).not.toHaveBeenCalled();
  });

  // Attachment-only sends are valid on the shared composer and must not leave an error bubble here.
  it("accepts an attachment-only send (no text)", async () => {
    const side = makeSideLoop();
    register(side, makeMainLoop());
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const result = await handler(ev("file:///index.html"), {
      input: "",
      attachments: [{ type: "image", image: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`, mimeType: "image/png" }],
    });

    expect(result).toMatchObject({ ok: true });
    expect(side.runTurn).toHaveBeenCalledTimes(1);
    const [, , , options] = side.runTurn.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      { attachments?: unknown[] },
    ];
    expect(options.attachments).toHaveLength(1);
  });

  // Refuse concurrent turns on the same loop; interleaved histories cannot be repaired by queue draining.
  it("refuses a second send while a side turn is still streaming", async () => {
    let releaseTurn!: () => void;
    const side = makeSideLoop();
    side.runTurn = vi.fn(
      () => new Promise((resolve) => { releaseTurn = () => resolve({ route: "chat" }); }),
    );
    register(side, makeMainLoop());
    const handler = handlers.get(CHANNELS.sidechat.send)!;

    const first = handler(ev("file:///index.html"), { input: "first", sendRequestId: "first-request" });
    const second = await handler(ev("file:///index.html"), { input: "second", sendRequestId: "second-request" });

    expect(second).toMatchObject({ ok: false, error: "streaming-active" });
    expect(side.runTurn).toHaveBeenCalledTimes(1);
    expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "user_message")
      .map(({ payload }) => (payload as { sendRequestId?: string }).sendRequestId)).toEqual(["first-request"]);

    releaseTurn();
    await first;

    const settledTurn = vi.fn(async () => ({ route: "chat" }));
    side.runTurn = settledTurn;
    const third = await handler(ev("file:///index.html"), { input: "third", sendRequestId: "third-request" });
    expect(third).toMatchObject({ ok: true });
    expect(settledTurn).toHaveBeenCalledTimes(1);
    expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "user_message")
      .map(({ payload }) => (payload as { sendRequestId?: string }).sendRequestId)).toEqual(["first-request", "third-request"]);
  });

  it("can start the next turn while an earlier failed reply awaits origin persistence", async () => {
    const originReady = deferred<void>();
    const nextTurnReady = deferred<{ route: string }>();
    const side = makeSideLoop();
    const main = makeMainLoop();
    const store = makeSideChatStore();
    store.sessions.saveSessionMetadata.mockReturnValueOnce(originReady.promise);
    side.runTurn.mockImplementationOnce(async (...args: unknown[]) => {
      (args[1] as { onError: (message: string) => void }).onError("First turn failed");
      throw new Error("First turn failed");
    }).mockReturnValueOnce(nextTurnReady.promise);
    register(side, main, false, store);
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const first = handler(ev("file:///index.html"), {
      input: "first", originSessionId: main.getSessionId(), sendRequestId: "first-request",
    });
    let firstSettled = false;
    void Promise.resolve(first).then(() => { firstSettled = true; });
    let next: unknown;
    try {
      await vi.waitFor(() => expect(store.sessions.saveSessionMetadata).toHaveBeenCalledOnce());
      next = handler(ev("file:///index.html"), {
        input: "next", originSessionId: main.getSessionId(), sendRequestId: "next-request",
      });
      expect(firstSettled).toBe(false);
      await vi.waitFor(() => expect(side.runTurn).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "user_message")
        .map(({ payload }) => (payload as { sendRequestId?: string }).sendRequestId)).toEqual(["first-request", "next-request"]));
    } finally {
      originReady.resolve(undefined);
      nextTurnReady.resolve({ route: "chat" });
      await Promise.all([first, next]);
    }
  });

  it("fails closed when the side-chat loop is absent", async () => {
    register(undefined, makeMainLoop());
    const handler = handlers.get(CHANNELS.sidechat.send)!;
    const result = await handler(ev("file:///index.html"), { input: "hello" });
    expect(result).toMatchObject({ ok: false, error: "side-chat-unavailable" });
  });
});

describe("side-chat parentage", () => {
  const PARENT = "89df5053-7dd8-4550-85c5-1a11011f7868";

  it("keeps the first parent when consecutive turns overlap origin persistence", async () => {
    const entered = deferred<void>();
    const completion = deferred<void>();
    let metadata: Record<string, unknown> | null = null;
    const store = makeSideChatStore();
    store.sessions.readSessionMetadataStrict.mockImplementation(() => storedMetadata(metadata));
    store.sessions.saveSessionMetadata.mockImplementation(async (_id, next) => {
      entered.resolve(undefined);
      await completion.promise;
      metadata = next;
    });
    const side = makeSideLoop();
    register(side, makeMainLoop(), false, store);
    const send = handlers.get(CHANNELS.sidechat.send)!;
    const first = send(ev("file:///index.html"), { input: "First prompt", originSessionId: PARENT, sendRequestId: "first-request" });
    let second: unknown;
    try {
      await entered.promise;
      second = send(ev("file:///index.html"), {
        input: "Second prompt", originSessionId: side.getSessionId(), sendRequestId: "second-request",
      });
      await vi.waitFor(() => expect(side.runTurn).toHaveBeenCalledTimes(2));
      expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "done")).toHaveLength(0);
    } finally {
      completion.resolve(undefined);
      await Promise.all([first, second]);
    }
    expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "done")).toHaveLength(2);
    expect(metadata).toMatchObject({ originSessionId: PARENT });
    expect(store.sessions.saveSessionMetadata).toHaveBeenCalledOnce();
  });

  it("records the conversation a side chat belongs to on its first turn", async () => {
    const store = makeSideChatStore();
    register(makeSideLoop(), makeMainLoop(), false, store);
    const handler = handlers.get(CHANNELS.sidechat.send)!;

    await handler(ev("file:///index.html"), { input: "hello", originSessionId: PARENT });

    expect(store.sessions.saveSessionMetadata).toHaveBeenCalledWith(
      "34fd6270-309d-4e47-878b-75c0742a6ac2",
      expect.objectContaining({ originSessionId: PARENT }),
    );
  });

  it("does not re-parent a side chat that already has a conversation", async () => {
    const store = makeSideChatStore({ originSessionId: "11111111-2222-3333-4444-555555555555" });
    register(makeSideLoop(), makeMainLoop(), false, store);
    const handler = handlers.get(CHANNELS.sidechat.send)!;

    await handler(ev("file:///index.html"), { input: "hello", originSessionId: PARENT });

    expect(store.sessions.saveSessionMetadata).not.toHaveBeenCalled();
  });

  it("ignores a parent that is not a session id, and still runs the turn", async () => {
    const store = makeSideChatStore();
    const side = makeSideLoop();
    register(side, makeMainLoop(), false, store);
    const handler = handlers.get(CHANNELS.sidechat.send)!;

    const result = await handler(ev("file:///index.html"), {
      input: "hello",
      originSessionId: "../../etc/passwd",
    });

    expect(result).toMatchObject({ ok: true });
    expect(side.runTurn).toHaveBeenCalledTimes(1);
    expect(store.sessions.saveSessionMetadata).not.toHaveBeenCalled();
  });
});

describe("side-chat turns bound to a pane", () => {
  beforeEach(() => browserTabRegistry.__reset());

  it.each([undefined, false, true])("binds the pane tab and records its reported empty state %s", async (browserSlotEmpty) => {
    const panes = makePanePool();
    register(makeSideLoop(), makeMainLoop(), false, makeSideChatStore(), panes);
    const send = handlers.get(CHANNELS.sidechat.send)!;
    await expect(send(ev("file:///index.html"), {
      input: "fill the form", surface: { kind: "browser", tabId: "browser:pane", browserSlotEmpty },
    })).resolves.toMatchObject({ ok: true });
    const paneSession = panes.get(7, "browser:pane")!.getSessionId();
    expect(browserTabRegistry.conversationSurface(7, paneSession)).toEqual({ kind: "browser", tabId: "browser:pane" });
    expect(browserTabRegistry.emptyBrowserPaneTab(7, paneSession)).toBe(browserSlotEmpty === true ? "browser:pane" : undefined);
  });

  it.each([
    [{ kind: "window", tabId: "x" }],
    [{ kind: "browser", tabId: "" }],
    [{ kind: "browser", tabId: "browser:pane", browserSlotEmpty: "true" }],
    [{ kind: "terminal", tabId: "terminal:1", browserSlotEmpty: true }],
    ["browser:pane"],
  ])("refuses a malformed surface %j and runs no turn", async (surface) => {
    const side = makeSideLoop();
    const panes = makePanePool();
    register(side, makeMainLoop(), false, makeSideChatStore(), panes);
    await expect(handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html"), { input: "x", surface }))
      .resolves.toEqual({ ok: false, error: "invalid-surface" });
    expect(side.runTurn).not.toHaveBeenCalled();
    expect(panes.resolve).not.toHaveBeenCalled();
  });

  it("refuses a surface from a sender that is no main window", async () => {
    const side = makeSideLoop();
    const panes = makePanePool();
    register(side, makeMainLoop(), false, makeSideChatStore(), panes);
    await expect(handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 9), {
      input: "x", surface: { kind: "terminal", tabId: "terminal:1" },
    })).resolves.toEqual({ ok: false, error: "unauthorized-frame" });
    expect(side.runTurn).not.toHaveBeenCalled();
    expect(panes.resolve).not.toHaveBeenCalled();
  });
});

// Model one held session per loop and unique ids so pane isolation tests cannot share accidental state.
let mintedSessions = 0;
const mintSession = () => `00000000-0000-4000-8000-${String(++mintedSessions).padStart(12, "0")}`;
function makeSessionLoop(files: Record<string, unknown[]>, start = mintSession()) {
  const loop = makeSideLoop();
  let current = start;
  loop.getSessionId.mockImplementation(() => current);
  loop.newConversation.mockImplementation(async () => {
    current = mintSession();
  });
  loop.loadSession.mockImplementation(async (id: string) => {
    if (!(id in files)) return false;
    current = id;
    return true;
  });
  loop.getHistory.mockImplementation(() => ({ getMessages: vi.fn((): unknown[] => files[current] ?? []) }));
  const sessionOfTurn: string[] = [];
  loop.runTurn.mockImplementation(async (_input, callbacks) => {
    sessionOfTurn.push(current);
    callbacks.onInputAdmitted?.();
    return { route: "chat" };
  });
  return Object.assign(loop, { sessionOfTurn });
}

function makePaneStore(files: Record<string, unknown[]>, paneOf: Record<string, string> = {}) {
  const metadata = new Map<string, Record<string, unknown>>(
    Object.entries(paneOf).map(([sessionId, tabId]) => [sessionId, { paneTabId: tabId }]),
  );
  return {
    metadata,
    sessions: {
      readSessionMetadataStrict: vi.fn((id: string) => storedMetadata(metadata.get(id))),
      saveSessionMetadata: vi.fn(async (id: string, next: Record<string, unknown>) => { metadata.set(id, next); }),
      updateSessionMetadata,
      findPaneSession: vi.fn((tabId: string) => [...metadata.entries()]
        .find(([id, row]) => row.paneTabId === tabId && row.archivedAt === undefined && id in files)?.[0]),
      loadSession: vi.fn((id: string) => files[id] ?? null),
      hasSessionTranscript: vi.fn((id: string) => id in files),
      updateSessionRowFields: vi.fn(async (id: string, fields: Record<string, unknown>) => {
        metadata.set(id, { ...(metadata.get(id) ?? {}), ...fields });
      }),
    },
  };
}

const PANE_A = { kind: "browser", tabId: "browser:0000000a-1" } as const;
const PANE_B = { kind: "terminal", tabId: "terminal:0000000a-2" } as const;
const RAIL_SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_RAIL_SESSION = "22222222-2222-4222-8222-222222222222";
const STORED_PANE_SESSION = "33333333-3333-4333-8333-333333333333";

describe("pane chats are their own conversations", () => {
  beforeEach(() => browserTabRegistry.__reset());

  function setup(files: Record<string, unknown[]> = {}, paneOf: Record<string, string> = {}) {
    const rail = makeSessionLoop(files, RAIL_SESSION);
    const store = makePaneStore(files, paneOf);
    const panes = makePanePool(() => makeSessionLoop(files));
    register(rail, makeMainLoop(), false, store, panes);
    const pane = (tab: { tabId: string }) => panes.get(7, tab.tabId) as ReturnType<typeof makeSessionLoop> | undefined;
    return { rail, store, panes, pane, files };
  }
  const sendFrom = (payload: Record<string, unknown>, sender = rendererContents()) =>
    handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1, sender), payload);
  const endPane = (tab: { tabId: string }, reason: string) =>
    handlers.get(CHANNELS.sidechat.endPaneChat)!(ev("file:///index.html"), { tabId: tab.tabId, reason });

  const keyboardSend = { input: "hello", sessionId: OTHER_RAIL_SESSION, inputOrigin: "user-keyboard", userActivation: true };

  it.each([false, true])("runs after window loss during rail load with takeover %s", async takeover => {
    const { rail } = setup({ [OTHER_RAIL_SESSION]: [] });
    const owner = rendererContents();
    const sender = takeover ? rendererContents(2) : owner;
    await sendFrom({ input: "previous" }, owner);
    const loading = deferred<void>();
    const load = rail.loadSession.getMockImplementation();
    if (!load) throw new Error("Missing rail session loader");
    rail.loadSession.mockImplementationOnce(async (...args) => {
      await loading.promise;
      return load(...args);
    });
    const pending = sendFrom(keyboardSend, sender);
    await vi.waitFor(() => expect(rail.loadSession).toHaveBeenCalledOnce());
    sender.emit("render-process-gone");
    loading.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(rail.sessionOfTurn).toEqual([RAIL_SESSION, OTHER_RAIL_SESSION]);
    expect(setSideChatOwnerContents).toHaveBeenLastCalledWith(sender);
    expect(rail.runTurn.mock.calls.at(-1)?.at(-1)).toMatchObject({ inputOrigin: "user-keyboard" });
  });

  it.each(["offline", "unknown"])("keeps rail ownership and pending input for an %s sender at entry", async state => {
    const { rail } = setup({ [OTHER_RAIL_SESSION]: [] });
    const owner = rendererContents();
    await sendFrom({ input: "previous" }, owner);
    rail.hasProvider.mockReturnValue(false);
    const queueInput = handlers.get(CHANNELS.sidechat.queueInput);
    if (!queueInput) throw new Error("Missing side chat queue handler");
    const queue = (command: ConversationInputCommand) => queueInput(
      ev("file:///index.html", 1, owner), command, RAIL_SESSION,
    ) as Promise<ConversationInputReply>;
    const initial = await queue({ kind: "snapshot" });
    if (!initial.ok) throw new Error(initial.error);
    const before = await queue({ kind: "add", generation: initial.snapshot.generation, mode: "queue", text: "pending" });
    expect(before).toMatchObject({ ok: true, snapshot: { rows: [{ text: "pending" }] } });
    const sender = state === "offline" ? rendererContents(2) : Object.assign(rendererContents(9), { id: 2 });
    if (state === "offline") sender.emit("render-process-gone");
    try {
      expect(await sendFrom(keyboardSend, sender)).toEqual({ ok: false, error: "input-attestation-refused" });
      expect(rail.loadSession).not.toHaveBeenCalled();
      expect(rail.getSessionId()).toBe(RAIL_SESSION);
      expect(rail.runTurn).toHaveBeenCalledOnce();
      expect(setSideChatOwnerContents).toHaveBeenLastCalledWith(owner);
      expect(approvalSurfaceRegistry.resolve(RAIL_SESSION)).toBe(testSurface(owner));
      expect(await queue({ kind: "snapshot" })).toEqual(before);
    } finally {
      owner.emit("did-navigate");
    }
  });

  it("binds command controls to the exact side session and its renderer owner", async () => {
    const { rail, pane } = setup();
    await sendFrom({ input: "rail" });
    await sendFrom({ input: "pane", surface: PANE_A });
    const paneSessionId = pane(PANE_A)!.getSessionId();
    const listHandler = handlers.get(CHANNELS.sidechat.listShellTasks);
    if (!listHandler) throw new Error("Missing side chat shell task handler");
    const list = vi.spyOn(shellTasks, "listShellTasks").mockReturnValue([]);
    const control = vi.spyOn(shellTasks, "controlShellTask").mockReturnValue({ ok: true, shellId: "owned-shell" });
    try {
      expect(await listHandler(ev("file:///index.html"), RAIL_SESSION)).toEqual([]);
      expect(list).toHaveBeenLastCalledWith(RAIL_SESSION, null);
      expect(await listHandler(ev("file:///index.html"), RAIL_SESSION, "owned-shell")).toEqual([]);
      expect(list).toHaveBeenLastCalledWith(RAIL_SESSION, "owned-shell");
      expect(await listHandler(ev("file:///index.html", 2), paneSessionId, "owned-shell")).toEqual([]);
      expect(list).toHaveBeenCalledTimes(2);
      expect(await handlers.get(CHANNELS.sidechat.controlShellTask)!(ev("file:///index.html"), paneSessionId, "background")).toEqual({ ok: true, shellId: "owned-shell" });
      expect(control).toHaveBeenCalledWith(paneSessionId, "background", undefined);
      expect(await handlers.get(CHANNELS.sidechat.controlShellTask)!(ev("file:///index.html", 2), paneSessionId, "background")).toEqual({ ok: false, error: "session-changed" });
      expect(await handlers.get(CHANNELS.sidechat.controlShellTask)!(ev("file:///index.html", 2), RAIL_SESSION, "background")).toEqual({ ok: false, error: "session-changed" });
      rail.getSessionId.mockReturnValue(OTHER_RAIL_SESSION);
      expect(await handlers.get(CHANNELS.sidechat.controlShellTask)!(ev("file:///index.html"), RAIL_SESSION, "background")).toEqual({ ok: false, error: "session-changed" });
      expect(control).toHaveBeenCalledTimes(1);
    } finally { list.mockRestore(); control.mockRestore(); }
  });

  it("runs a pane's turn on that pane's own loop, binds it to the pane and records the pane on its row", async () => {
    const { rail, store, pane } = setup();
    await expect(sendFrom({ input: "read it", surface: PANE_A })).resolves.toMatchObject({ ok: true });
    const loop = pane(PANE_A)!;
    expect(loop.sessionOfTurn).toEqual([loop.getSessionId()]);
    expect(rail.runTurn).not.toHaveBeenCalled();
    expect(browserTabRegistry.paneConversation(7, PANE_A.tabId)).toBe(loop.getSessionId());
    await vi.waitFor(() => expect(store.metadata.get(loop.getSessionId())).toMatchObject({ paneTabId: PANE_A.tabId }));
  });

  it("leaves the rail's window as the rail's: a pane turn does not claim it", async () => {
    setup();
    vi.mocked(setSideChatOwnerContents).mockClear();
    await sendFrom({ input: "page", surface: PANE_A });
    expect(setSideChatOwnerContents).not.toHaveBeenCalled();
    await sendFrom({ input: "rail" });
    expect(setSideChatOwnerContents).toHaveBeenCalledOnce();
  });

  it("streams two panes and the rail at the same time, each on its own loop", async () => {
    const { rail, pane } = setup();
    await sendFrom({ input: "warm up", surface: PANE_A });
    const holdA = deferred<{ route: string }>();
    pane(PANE_A)!.runTurn.mockImplementationOnce(async () => holdA.promise);
    const turnA = sendFrom({ input: "slow page", surface: PANE_A });
    await vi.waitFor(() => expect(pane(PANE_A)!.runTurn).toHaveBeenCalledTimes(2));
    await expect(sendFrom({ input: "terminal", surface: PANE_B })).resolves.toMatchObject({ ok: true });
    await expect(sendFrom({ input: "rail" })).resolves.toMatchObject({ ok: true });
    await expect(sendFrom({ input: "again", surface: PANE_A })).resolves.toEqual({ ok: false, error: "streaming-active" });
    holdA.resolve({ route: "chat" });
    await expect(turnA).resolves.toMatchObject({ ok: true });
    expect(pane(PANE_B)!.runTurn).toHaveBeenCalledTimes(1);
    expect(rail.runTurn).toHaveBeenCalledTimes(1);
    expect(pane(PANE_A)!.getSessionId()).not.toBe(pane(PANE_B)!.getSessionId());
  });

  it.each(["new", "closed"])("runs a rail turn in the rail's own session after the pane chat ended (%s)", async (reason) => {
    const { rail, pane, files } = setup({ [RAIL_SESSION]: [] });
    await sendFrom({ input: "page", surface: PANE_A });
    const paneLoop = pane(PANE_A)!;
    const paneSession = paneLoop.getSessionId();
    files[paneSession] = [];
    await expect(endPane(PANE_A, reason)).resolves.toMatchObject({ ok: true, sessionId: paneSession });
    const freshRailView = "44444444-4444-4444-8444-444444444444";
    await expect(sendFrom({ input: "from the rail", sessionId: freshRailView })).resolves.toMatchObject({ ok: true });
    expect(rail.sessionOfTurn).toHaveLength(1);
    expect(rail.sessionOfTurn[0]).not.toBe(paneSession);
    expect(paneLoop.sessionOfTurn).toEqual([paneSession]);
  });

  it("refuses a delayed send to a closed pane and releases its unused loop", async () => {
    const { pane } = setup();
    await sendFrom({ input: "page", surface: PANE_A });
    await endPane(PANE_A, "closed");
    await expect(sendFrom({ input: "late", surface: PANE_A })).resolves.toEqual({ ok: false, error: "pane-chat-ended" });
    expect(pane(PANE_A)).toBeUndefined();
  });

  it("runs a rail turn in the session its view shows, not the one the rail loop last held", async () => {
    const { rail } = setup({ [RAIL_SESSION]: [], [OTHER_RAIL_SESSION]: [] });
    await sendFrom({ input: "this view", sessionId: OTHER_RAIL_SESSION });
    await sendFrom({ input: "that view", sessionId: RAIL_SESSION });
    expect(rail.sessionOfTurn).toEqual([OTHER_RAIL_SESSION, RAIL_SESSION]);
  });

  it("refuses to send or load in the rail a conversation a pane chat holds", async () => {
    const { rail, pane } = setup();
    await sendFrom({ input: "page", surface: PANE_A });
    const paneSession = pane(PANE_A)!.getSessionId();
    await expect(sendFrom({ input: "rail", sessionId: paneSession })).resolves.toEqual({ ok: false, error: "session-open-in-pane", paneTabId: PANE_A.tabId });
    await expect(handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html"), paneSession))
      .resolves.toEqual({ ok: false, error: "session-open-in-pane", paneTabId: PANE_A.tabId, messages: [] });
    expect(rail.runTurn).not.toHaveBeenCalled();
    expect(rail.loadSession).not.toHaveBeenCalled();
  });

  it("keeps a conversation out of the rail while its record cannot be read", async () => {
    const { rail, store } = setup({ [STORED_PANE_SESSION]: [] }, { [STORED_PANE_SESSION]: PANE_A.tabId });
    store.sessions.readSessionMetadataStrict.mockReturnValue({ failure: "locked" });
    await expect(handlers.get(CHANNELS.sidechat.load)?.(ev("file:///index.html"), STORED_PANE_SESSION))
      .resolves.toEqual({ ok: false, error: "session-unreadable", messages: [] });
    expect(rail.loadSession).not.toHaveBeenCalled();
  });

  it("opens a conversation with a damaged record in the rail and says where the copy is, but sends nothing to it unopened", async () => {
    const { rail, store } = setup({ [STORED_PANE_SESSION]: [] });
    const replaceDamagedMetadata = vi.fn(async () => "C:\\copy.bak");
    Object.assign(store.sessions, { replaceDamagedMetadata });
    store.sessions.readSessionMetadataStrict.mockReturnValue({ failure: "damaged" });
    await expect(sendFrom({ input: "rail", sessionId: STORED_PANE_SESSION, originSessionId: RAIL_SESSION }))
      .resolves.toEqual({ ok: false, error: "session-damaged" });
    expect(replaceDamagedMetadata).not.toHaveBeenCalled();
    rail.loadSession.mockRejectedValueOnce(new SessionMetadataUnreadableError(true));
    await expect(handlers.get(CHANNELS.sidechat.load)?.(ev("file:///index.html"), STORED_PANE_SESSION))
      .resolves.toMatchObject({ ok: true, savedDetailsCopy: "C:\\copy.bak" });
    expect(replaceDamagedMetadata).toHaveBeenCalledWith(STORED_PANE_SESSION);
  });

  it("keeps an unarchived pane conversation out of the rail when no pane holds it", async () => {
    const { rail, store } = setup({ [STORED_PANE_SESSION]: [] }, { [STORED_PANE_SESSION]: PANE_A.tabId });
    // The tab is open in no window: refused, with nothing to navigate to.
    await expect(handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html"), STORED_PANE_SESSION))
      .resolves.toEqual({ ok: false, error: "session-open-in-pane", messages: [] });
    // Open in this window: the refusal names it.
    browserTabRegistry.bindConversationSurface(STORED_PANE_SESSION, { windowId: 7, surface: PANE_A });
    await expect(sendFrom({ input: "rail", sessionId: STORED_PANE_SESSION, originSessionId: RAIL_SESSION }))
      .resolves.toEqual({ ok: false, error: "session-open-in-pane", paneTabId: PANE_A.tabId });
    // Open only in another window: refused, without that window's tab.
    await expect(handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html", 2), STORED_PANE_SESSION))
      .resolves.toEqual({ ok: false, error: "session-open-in-pane", messages: [] });
    browserTabRegistry.releasePaneConversation(7, PANE_A.tabId);
    expect(rail.loadSession).not.toHaveBeenCalled();
    expect(rail.runTurn).not.toHaveBeenCalled();
    expect(store.metadata.get(STORED_PANE_SESSION)).toEqual({ paneTabId: PANE_A.tabId });
    // A closed tab's archived chat still opens in the rail.
    store.metadata.set(STORED_PANE_SESSION, { paneTabId: PANE_A.tabId, archivedAt: "2026-11-02T00:00:00Z" });
    await expect(handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html"), STORED_PANE_SESSION)).resolves.toMatchObject({ ok: true });
  });

  it("surfaces a session metadata read failure instead of letting the rail take the conversation", async () => {
    const { rail, store } = setup({ [STORED_PANE_SESSION]: [] }, { [STORED_PANE_SESSION]: PANE_A.tabId });
    vi.spyOn(store.sessions, "readSessionMetadataStrict").mockImplementation(() => { throw new Error("metadata unreadable"); });
    await expect(Promise.resolve().then(() => handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html"), STORED_PANE_SESSION)))
      .rejects.toThrow("metadata unreadable");
    expect(rail.loadSession).not.toHaveBeenCalled();
  });

  it("does not offer another window's pane as a refusal navigation target", async () => {
    const { pane } = setup();
    await sendFrom({ input: "page", surface: PANE_A });
    const paneSession = pane(PANE_A)!.getSessionId();
    await expect(handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 2), {
      input: "other window", sessionId: paneSession, paneTabId: "terminal:abcd1234-1",
    })).resolves.toEqual({ ok: false, error: "session-open-in-pane" });
    await expect(handlers.get(CHANNELS.sidechat.load)!(ev("file:///index.html", 2), paneSession))
      .resolves.toEqual({ ok: false, error: "session-open-in-pane", messages: [] });
  });

  it("reopens a restored pane on its stored conversation, read before and continued on its first turn", async () => {
    const stored = [{ role: "user", content: "what is on this page?" }];
    const { pane } = setup({ [STORED_PANE_SESSION]: stored }, { [STORED_PANE_SESSION]: PANE_A.tabId });
    expect(await handlers.get(CHANNELS.sidechat.paneHistory)!(ev("file:///index.html"), { tabId: PANE_A.tabId }))
      .toMatchObject({ ok: true, sessionId: STORED_PANE_SESSION, messages: [{ role: "user", content: "what is on this page?" }] });
    await sendFrom({ input: "and now?", surface: PANE_A });
    expect(pane(PANE_A)!.sessionOfTurn).toEqual([STORED_PANE_SESSION]);
  });

  it("reopens from the unified binding when the session row has no pane hint", async () => {
    const stored = [{ role: "user", content: "continue this pane" }];
    const { pane } = setup({ [STORED_PANE_SESSION]: stored });
    browserTabRegistry.bindConversationSurface(STORED_PANE_SESSION, { windowId: 7, surface: PANE_A });
    expect(await handlers.get(CHANNELS.sidechat.paneHistory)!(ev("file:///index.html"), { tabId: PANE_A.tabId }))
      .toMatchObject({ ok: true, sessionId: STORED_PANE_SESSION, messages: stored });
    await sendFrom({ input: "continue", surface: PANE_A });
    expect(pane(PANE_A)!.sessionOfTurn).toEqual([STORED_PANE_SESSION]);
  });

  it("resumes a stored pane through the row hint in a non-primary window", async () => {
    const stored = [{ role: "user", content: "continue this pane" }];
    const { store, pane } = setup({ [STORED_PANE_SESSION]: stored }, { [STORED_PANE_SESSION]: PANE_A.tabId });
    const load = vi.fn((windowId: number) => windowId === 1 ? {
      version: 3 as const, panels: {}, tree: { kind: "leaf" as const, chatGroupId: "main" }, focusedId: "main",
      surfaces: {}, sideTabs: {}, panelOpenIds: ["main"], thumbnailOpenIds: [], openSurfaces: [],
    } : undefined);
    const save = vi.fn(async () => {});
    browserTabRegistry.setBindingPersistence({
      savedWindowId: () => 1, load, save,
      sessionExists: store.sessions.hasSessionTranscript,
    });
    expect(await handlers.get(CHANNELS.sidechat.paneHistory)!(ev("file:///index.html"), { tabId: PANE_A.tabId }))
      .toMatchObject({ ok: true, sessionId: STORED_PANE_SESSION, messages: stored });
    await expect(sendFrom({ input: "continue", surface: PANE_A })).resolves.toMatchObject({ ok: true });
    expect(load).toHaveBeenCalledWith(7);
    expect(load).toHaveBeenCalledWith(1);
    expect(store.sessions.findPaneSession).toHaveBeenCalledWith(PANE_A.tabId);
    expect(pane(PANE_A)!.loadSession).toHaveBeenCalledWith(STORED_PANE_SESSION, expect.anything());
    expect(pane(PANE_A)!.sessionOfTurn).toEqual([STORED_PANE_SESSION]);
    expect(browserTabRegistry.paneConversation(7, PANE_A.tabId)).toBe(STORED_PANE_SESSION);
    expect(save).not.toHaveBeenCalled();
  });

  it("reads a pane's live history from its loop once it holds the pane's conversation", async () => {
    const files: Record<string, unknown[]> = {};
    const { store, pane } = setup(files);
    await sendFrom({ input: "page", surface: PANE_A });
    files[pane(PANE_A)!.getSessionId()] = [{ role: "user", content: "page" }];
    const read = await handlers.get(CHANNELS.sidechat.paneHistory)!(ev("file:///index.html"), { tabId: PANE_A.tabId });
    expect(read).toMatchObject({ ok: true, sessionId: pane(PANE_A)!.getSessionId(), messages: [{ content: "page" }] });
    expect(store.sessions.loadSession).not.toHaveBeenCalled();
  });

  it("has no conversation for a pane that never chatted, nor for another window's pane", async () => {
    setup();
    await sendFrom({ input: "page", surface: PANE_A });
    const read = handlers.get(CHANNELS.sidechat.paneHistory)!;
    expect(await read(ev("file:///index.html"), { tabId: PANE_B.tabId })).toEqual({ ok: true, sessionId: null, messages: [] });
    expect(await read(ev("file:///index.html", 9), { tabId: PANE_A.tabId })).toEqual({ ok: false, error: "invalid-surface" });
    expect(await read(ev("file:///index.html"), { tabId: "" })).toEqual({ ok: false, error: "invalid-surface" });
  });

  it("refuses a pane request for a tab another window holds, or a tab id that is not one", async () => {
    const { store } = setup({ [STORED_PANE_SESSION]: [] }, { [STORED_PANE_SESSION]: PANE_B.tabId });
    const read = handlers.get(CHANNELS.sidechat.paneHistory)!;
    const end = handlers.get(CHANNELS.sidechat.endPaneChat)!;
    terminalOwners.set(PANE_B.tabId, 8);
    try {
      expect(await read(ev("file:///index.html"), { tabId: PANE_B.tabId })).toEqual({ ok: false, error: "invalid-surface" });
      await expect(end(ev("file:///index.html"), { tabId: PANE_B.tabId, reason: "closed" })).resolves.toEqual({ ok: false, error: "invalid-surface" });
      expect(store.sessions.loadSession).not.toHaveBeenCalled();
    } finally {
      terminalOwners.delete(PANE_B.tabId);
    }
    browserTabRegistry.bindConversationSurface("55555555-5555-4555-8555-555555555555", { windowId: 8, surface: PANE_A });
    expect(await read(ev("file:///index.html"), { tabId: PANE_A.tabId })).toEqual({ ok: false, error: "invalid-surface" });
    for (const tabId of ["terminal:1", "browser:pane", "../x"]) {
      expect(await read(ev("file:///index.html"), { tabId })).toEqual({ ok: false, error: "invalid-surface" });
    }
    expect(await read(ev("file:///index.html"), { tabId: PANE_B.tabId })).toMatchObject({ ok: true, sessionId: STORED_PANE_SESSION });
  });

  it("refuses a malformed session id and runs no turn", async () => {
    const { rail } = setup();
    await expect(sendFrom({ input: "x", sessionId: "../escape" })).resolves.toEqual({ ok: false, error: "invalid-session-id" });
    expect(rail.runTurn).not.toHaveBeenCalled();
  });

  describe("ending a pane chat", () => {
    it("starts the pane afresh on its own loop, and the last conversation is no longer the pane's", async () => {
      const files: Record<string, unknown[]> = {};
      const { store, pane } = setup(files);
      await sendFrom({ input: "page", surface: PANE_A });
      const loop = pane(PANE_A)!;
      const first = loop.getSessionId();
      files[first] = [];
      await vi.waitFor(() => expect(store.metadata.get(first)).toMatchObject({ paneTabId: PANE_A.tabId }));
      await expect(endPane(PANE_A, "new")).resolves.toEqual({ ok: true, sessionId: first });
      expect(store.metadata.get(first)?.paneTabId).toBeUndefined();
      expect(store.sessions.updateSessionRowFields).not.toHaveBeenCalled();
      await sendFrom({ input: "again", surface: PANE_A });
      expect(pane(PANE_A)).toBe(loop);
      expect(loop.sessionOfTurn).toEqual([first, loop.getSessionId()]);
      expect(loop.getSessionId()).not.toBe(first);
    });

    it("refuses a send that arrives while a pane is being started afresh, even after its last turn let go", async () => {
      const files: Record<string, unknown[]> = {};
      const { store, pane } = setup(files);
      await sendFrom({ input: "warm up", surface: PANE_A });
      const loop = pane(PANE_A)!;
      const first = loop.getSessionId();
      files[first] = [];
      const running = deferred<{ route: string }>();
      loop.runTurn.mockImplementationOnce(async () => running.promise);
      // Reset waits for durable row writes after the active turn has released the pane.
      const rowWrite = deferred<void>();
      store.sessions.saveSessionMetadata.mockImplementationOnce(async () => rowWrite.promise);
      const writesBefore = store.sessions.saveSessionMetadata.mock.calls.length;
      const turn = sendFrom({ input: "page", surface: PANE_A, originSessionId: RAIL_SESSION });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(2));
      const ending = endPane(PANE_A, "new");
      running.resolve({ route: "chat" });
      await vi.waitFor(() => expect(store.sessions.saveSessionMetadata.mock.calls.length).toBeGreaterThan(writesBefore));
      await expect(sendFrom({ input: "between", surface: PANE_A })).resolves.toEqual({ ok: false, error: "streaming-active" });
      rowWrite.resolve();
      await expect(ending).resolves.toMatchObject({ ok: true });
      await turn;
      expect(loop.runTurn).toHaveBeenCalledTimes(2);
      await expect(sendFrom({ input: "fresh", surface: PANE_A })).resolves.toMatchObject({ ok: true });
      expect(loop.sessionOfTurn.at(-1)).not.toBe(first);
    });

    it("archives a closed pane's conversation and drops its loop", async () => {
      const files: Record<string, unknown[]> = {};
      const { store, panes, pane } = setup(files);
      await sendFrom({ input: "page", surface: PANE_A });
      const session = pane(PANE_A)!.getSessionId();
      files[session] = [];
      await expect(endPane(PANE_A, "closed")).resolves.toEqual({ ok: true, sessionId: session });
      expect(store.sessions.updateSessionRowFields).toHaveBeenCalledWith(session, { archivedAt: expect.any(String) });
      expect(panes.get(7, PANE_A.tabId)).toBeUndefined();
      expect(browserTabRegistry.paneConversation(7, PANE_A.tabId)).toBeUndefined();
    });

    it("stops a closed pane's turn when the user closed it", async () => {
      const { pane } = setup();
      await sendFrom({ input: "warm up", surface: PANE_A });
      const loop = pane(PANE_A)!;
      const running = deferred<{ route: string }>();
      loop.runTurn.mockImplementationOnce(async () => running.promise);
      const turn = sendFrom({ input: "page", surface: PANE_A });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(2));
      const ending = endPane(PANE_A, "closed");
      await vi.waitFor(() => expect(loop.abortCurrentTurn).toHaveBeenCalled());
      running.resolve({ route: "chat" });
      await ending;
      await turn;
    });

    it("lets the turn that closed its own pane's page finish, then ends the pane chat", async () => {
      const files: Record<string, unknown[]> = {};
      const { store, panes, pane } = setup(files);
      await sendFrom({ input: "warm up", surface: PANE_A, sendRequestId: "warm" });
      const loop = pane(PANE_A)!;
      files[loop.getSessionId()] = [];
      const running = deferred<{ route: string }>();
      loop.runTurn.mockImplementationOnce(async () => running.promise);
      const turn = sendFrom({ input: "close this tab", surface: PANE_A, sendRequestId: "closer" });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(2));
      const closedByAgent = vi.spyOn(browserTabRegistry, "isClosedByAgent").mockReturnValue(true);
      try {
        await expect(handlers.get(CHANNELS.sidechat.abort)!(ev("file:///index.html"), { sendRequestId: "closer" })).resolves.toEqual({ ok: true });
        await expect(endPane(PANE_A, "closed")).resolves.toMatchObject({ ok: true });
        expect(loop.abortCurrentTurn).not.toHaveBeenCalled();
        expect(store.sessions.updateSessionRowFields).not.toHaveBeenCalled();
        running.resolve({ route: "chat" });
        await expect(turn).resolves.toMatchObject({ ok: true });
        await vi.waitFor(() => expect(store.sessions.updateSessionRowFields).toHaveBeenCalledWith(loop.getSessionId(), { archivedAt: expect.any(String) }));
        expect(panes.get(7, PANE_A.tabId)).toBeUndefined();
      } finally {
        closedByAgent.mockRestore();
      }
    });

    it("sends nothing and binds nothing when the pane closed while its conversation was loading", async () => {
      const { pane } = setup({ [STORED_PANE_SESSION]: [] }, { [STORED_PANE_SESSION]: PANE_A.tabId });
      const loading = deferred<void>();
      const send = sendFrom({ input: "page", surface: PANE_A });
      while (!pane(PANE_A)) await Promise.resolve();
      const loop = pane(PANE_A)!;
      loop.loadSession.mockImplementationOnce(async () => { await loading.promise; return true; });
      await expect(endPane(PANE_A, "closed")).resolves.toMatchObject({ ok: true });
      loading.resolve();
      await expect(send).resolves.toEqual({ ok: false, error: "pane-chat-ended" });
      expect(loop.runTurn).not.toHaveBeenCalled();
      expect(browserTabRegistry.paneConversation(7, PANE_A.tabId)).toBeUndefined();
    });

    it("refuses a reason it does not know", async () => {
      setup();
      await expect(endPane(PANE_A, "later")).resolves.toEqual({ ok: false, error: "invalid-input" });
    });
  });

  it("ends every pane chat of a window when that window navigates away", async () => {
    const { panes } = setup();
    const sender = rendererContents();
    await sendFrom({ input: "page", surface: PANE_A }, sender);
    await sendFrom({ input: "terminal", surface: PANE_B }, sender);
    sender.emit("did-navigate");
    expect(panes.all()).toEqual([]);
    expect(browserTabRegistry.paneConversation(7, PANE_A.tabId)).toBeUndefined();
    expect(browserTabRegistry.paneConversation(7, PANE_B.tabId)).toBeUndefined();
  });

  it("reads a pane chat's sub-agent transcript by the pane's own session", async () => {
    const { pane } = setup();
    await sendFrom({ input: "page", surface: PANE_A });
    const result = await handlers.get(CHANNELS.sidechat.getSubAgentTranscript)!(ev("file:///index.html"), {
      originSessionId: pane(PANE_A)!.getSessionId(), childSessionId: "55555555-5555-4555-8555-555555555555",
    });
    expect(result).toEqual({ ok: false, error: "sub-agent-runner-unavailable" });
  });
});

// The real path a pane chat send takes: the side-chat IPC handler, the pane's ConversationLoop, and terminal_run into the bound host
// terminal, with session Allow selected and an ordinary exact shell rule saved. Only a send main verified as a keyboard gesture may type; a queued auto-send or an
// unverified keyboard claim never reaches the PTY and asks no one.
describe("pane chat send origin through the real loop to the host terminal", () => {
  const WINDOW = 7;
  // Each send binds a fresh tab: the registry remembers a tab's pane chat across tests.
  let hostTabs = 0;
  let HOST = "";
  let dir: string;
  beforeEach(() => {
    HOST = `terminal:0000c0de-${++hostTabs}`;
    dir = realpathSync(mkdtempSync(join(tmpdir(), "ave-sidechat-host-terminal-")));
    terminalOwners.set(HOST, WINDOW);
  });
  afterEach(() => {
    __resetTerminalBlocksForTest();
    terminalOwners.delete(HOST);
    rmSync(dir, { recursive: true, force: true });
  });

  async function paneSend(origin: Record<string, unknown>) {
    const pane = await createPaneHostTerminalLoop(dir, WINDOW, HOST);
    const provider = new ScriptedTurnProvider([
      [
        { type: "tool_call", id: "t1", name: "terminal_run", input: { command: "printf ready", waitSeconds: 0 } } as StreamEvent,
        { type: "message_complete", stopReason: "tool_use" } as StreamEvent,
      ],
      [{ type: "text_delta", text: "done" } as StreamEvent, { type: "message_complete", stopReason: "end_turn" } as StreamEvent],
    ]);
    const providerRounds = vi.spyOn(provider, "streamTurn");
    (pane.loop as unknown as { provider: LLMProvider | null }).provider = provider;
    register(makeSideLoop(), makeMainLoop(), false, makeSideChatStore(), makePanePool(() => pane.loop as never));
    const result = await runWithToolExecutionCwd(dir, () => handlers.get(CHANNELS.sidechat.send)!(ev("file:///index.html", 1), {
      input: "run printf ready", surface: { kind: "terminal", tabId: HOST }, ...origin,
    }));
    const release = { kind: "release" as const, sessionId: pane.loop.getSessionId() };
    updateApprovalSurface(release);
    return { result, typed: pane.typed, asked: pane.asked, providerRounds: providerRounds.mock.calls.length };
  }

  it.each([
    ["a queued auto-send", { inputOrigin: "queue-auto" }],
    ["a send that names no origin", {}],
  ])("%s runs the turn but types nothing and shows no card", async (_label, origin) => {
    const sent = await paneSend(origin);
    expect(sent.result).toMatchObject({ ok: true });
    expect(sent.providerRounds).toBe(2);
    expect(sent.asked).toEqual([]);
    expect(sent.typed).toEqual([]);
  });

  it("refuses a keyboard claim whose gesture token preload did not consume, before any turn", async () => {
    const sent = await paneSend({ inputOrigin: "user-keyboard", userActivation: false });
    expect(sent.result).toEqual(USER_KEYBOARD_REQUIRED);
    expect(sent.providerRounds).toBe(0);
    expect(sent.typed).toEqual([]);
  });

  it("types a verified keyboard send's command once with session Allow, with no card (control)", async () => {
    const sent = await paneSend({ inputOrigin: "user-keyboard", userActivation: true });
    expect(sent.result).toMatchObject({ ok: true });
    expect(sent.asked).toEqual([]);
    expect(sent.typed).toEqual(["printf ready"]);
  });
});

describe("host input queue through the side-chat adapter", () => {
  it.each(["rail", "pane"] as const)("drains three after-response rows in separate FIFO %s model requests", async kind => {
    const owner = rendererContents();
    const event = ev("file:///index.html", 1, owner);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps());
    const surface = kind === "pane" ? { kind: "terminal", tabId: "terminal:queue-fifo" } : undefined;
    const pasted = `----- Pasted text #1 (900 lines) -----\n${"a pasted line\n".repeat(900)}----- end Pasted text #1 -----`;
    const prompts = ["Start", "A", pasted, "C"];
    const responses = prompts.map(() => deferred<void>());
    const requests: string[][] = [];
    loop.provider = {
      vendor: "openai",
      async *streamTurn({ messages }) {
        const response = responses[requests.length];
        const lastAnswer = messages.findLastIndex(message => message.role === "assistant");
        requests.push(messages.slice(lastAnswer + 1).flatMap(message =>
          message.role === "user" && message.meta?.requestOnly !== true ? [userContentText(message.content)] : []));
        await response?.promise;
        yield { type: "text_delta", text: "Answer" };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    register(kind === "rail" ? loop : makeSideLoop(), makeMainLoop(), false,
      makeSideChatStore(), makePanePool(() => loop as never));
    const send = handlers.get(CHANNELS.sidechat.send);
    const queue = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !queue) throw new Error("Missing side chat handlers");
    const command = (input: ConversationInputCommand) => queue(event, input, loop.getSessionId()) as Promise<ConversationInputReply>;
    const first = send(event, { input: prompts[0], surface });
    try {
      await vi.waitFor(() => expect(requests).toEqual([["Start"]]));
      const snapshot = await command({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error(snapshot.error);
      for (const text of prompts.slice(1)) {
        expect(await command({ kind: "add", generation: snapshot.snapshot.generation, mode: "queue", text }))
          .toMatchObject({ ok: true, running: true });
      }
      expect(requests).toEqual([["Start"]]);
      for (const [index, response] of responses.entries()) {
        await vi.waitFor(() => expect(requests).toEqual(prompts.slice(0, index + 1).map(prompt => [prompt])));
        response.resolve();
      }
      await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({
        running: false, snapshot: { paused: false, rows: [] },
      }));
      expect(requests.slice(1)).toEqual([["A"], [pasted], ["C"]]);
    } finally {
      for (const response of responses) response.resolve();
      await first;
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });

  it.each(["rail", "pane"] as const)("publishes an owned failure for a thrown queued %s turn before going idle", async kind => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const rail = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("8980a589-6913-4fa4-b0b4-c909ada6504d");
    const loop = Object.assign(kind === "rail" ? rail : pane, { hasActiveTurn: () => false });
    const surface = kind === "pane" ? { kind: "terminal", tabId: "terminal:0c3589aa-02" } : undefined;
    const first = deferred<{ route: string; stopReason: string }>();
    const queued = deferred<void>();
    loop.runTurn.mockReturnValueOnce(first.promise).mockImplementationOnce(async (_input, callbacks) => {
      // This turn was admitted and streamed a partial answer before execution failed.
      callbacks.onInputAdmitted?.();
      callbacks.onTextDelta?.("Partial queued answer");
      await queued.promise;
      throw new Error("Execution failed");
    });
    register(rail, makeMainLoop(), false, makeSideChatStore(), makePanePool(() => pane));
    const send = handlers.get(CHANNELS.sidechat.send);
    const queueInput = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !queueInput) throw new Error("Missing side chat handlers");
    const command = (input: ConversationInputCommand) => queueInput(event, input, loop.getSessionId()) as Promise<ConversationInputReply>;
    try {
      const pending = send(event, { input: "Start", surface });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledOnce());
      if (kind === "pane") {
        // A newly created pane has no session id when its composer first subscribes.
        // Publish the running state even if the renderer never requested a snapshot.
        expect(sent).toContainEqual(expect.objectContaining({
          channel: CHANNELS.sidechat.queueUpdated,
          payload: expect.objectContaining({ sessionId: pane.getSessionId(), running: true }),
        }));
      }
      const snapshot = await command({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error(snapshot.error);
      expect(await command({ kind: "add", generation: snapshot.snapshot.generation, mode: "queue", text: "Next" }))
        .toMatchObject({ ok: true, running: true });
      first.resolve({ route: "chat", stopReason: "end_turn" });
      await pending;
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(2));
      expect(await command({ kind: "snapshot" })).toMatchObject({ running: true, snapshot: { rows: [] } });
      queued.resolve();
      await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({ running: false, snapshot: { paused: true, rows: [] } }));
      const frames = sent.flatMap(({ channel, payload }) => channel === CHANNELS.sidechat.stream
        ? [payload as { type: string; streamId: number; sendRequestId?: string; hostSubmitted?: boolean }] : []);
      const prelude = frames.find(frame => frame.type === "user_message" && frame.hostSubmitted);
      if (!prelude) throw new Error("Missing queued prelude");
      expect(prelude).toMatchObject({ sendRequestId: expect.any(String), streamId: expect.any(Number) });
      const terminals = frames.filter(frame => frame.streamId === prelude.streamId && (frame.type === "done" || frame.type === "error"));
      expect(terminals).toMatchObject([{ type: "error" }]);
      expect(sent.findIndex(({ payload }) => payload === terminals[0])).toBeLessThan(
        sent.findLastIndex(({ channel, payload }) => channel === CHANNELS.sidechat.queueUpdated
          && (payload as { running: boolean }).running === false),
      );
    } finally {
      first.resolve({ route: "chat", stopReason: "end_turn" });
      queued.resolve();
      owner.emit("did-navigate");
    }
  });

  it.each([
    ["rail", false], ["pane", false], ["rail", true],
  ] as const)("pauses the %s queue when Stop arrives while side metadata settles (overlap: %s)", async (kind, overlap) => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const rail = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("8980a589-6913-4fa4-b0b4-c909ada6504d");
    const surface = kind === "pane" ? { kind: "terminal", tabId: "terminal:0c3589aa-02" } : undefined;
    const running = deferred<{ route: string; stopReason: string }>();
    const concurrent = deferred<{ route: string; stopReason: string }>();
    const loop = kind === "rail" ? rail : pane;
    Object.assign(loop, { hasActiveTurn: vi.fn(() => false) });
    loop.runTurn.mockReturnValueOnce(running.promise);
    const metadata = deferred<void>();
    const store = makeSideChatStore();
    store.sessions.saveSessionMetadata.mockReturnValueOnce(metadata.promise);
    register(rail, makeMainLoop(), true, store, makePanePool(() => pane));
    const send = handlers.get(CHANNELS.sidechat.send);
    const abort = handlers.get(CHANNELS.sidechat.abort);
    const queue = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !abort || !queue) throw new Error("Missing side chat handlers");
    const command = (input: ConversationInputCommand) => queue(event, input, loop.getSessionId()) as Promise<ConversationInputReply>;
    const requestId = "c6053b0b-36df-4912-adf4-d042cbb601e3";

    try {
      const first = send(event, { input: "original", sendRequestId: requestId, surface, originSessionId: "11111111-2222-3333-4444-555555555555" });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledOnce());
      const snapshot = await command({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error(snapshot.error);
      expect(snapshot.running).toBe(true);
      const { generation } = snapshot.snapshot;
      expect(await command({ kind: "add", generation, mode: "queue", text: "after the turn" })).toMatchObject({ ok: true });
      expect(await command({ kind: "add", generation, mode: "steer", text: "second steer" })).toMatchObject({ ok: true });
      running.resolve({ route: "chat", stopReason: "end_turn" });
      await vi.waitFor(() => expect(store.sessions.saveSessionMetadata).toHaveBeenCalledOnce());
      expect(await command({ kind: "snapshot" })).toMatchObject({ running: true });
      let next: unknown;
      if (overlap) {
        loop.runTurn.mockReturnValueOnce(concurrent.promise);
        next = send(event, { input: "concurrent", sendRequestId: "concurrent-request", surface });
        await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(2));
      }
      await expect(abort(event, { sendRequestId: requestId })).resolves.toEqual({ ok: true });
      expect(await command({ kind: "snapshot" })).toMatchObject({ running: true, snapshot: { paused: true } });
      expect(loop.abortCurrentTurn).not.toHaveBeenCalled();
      if (overlap) {
        // Resume remains deferred, and the newer turn's interruption still pauses the queue.
        expect(await command({ kind: "resume", generation })).toMatchObject({ ok: true, snapshot: { paused: false } });
        concurrent.resolve({ route: "chat", stopReason: "interrupted" });
        await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({ snapshot: { paused: true } }));
      }
      metadata.resolve();
      await Promise.all([first, next]);
      const directInputs = overlap ? ["original", "concurrent"] : ["original"];
      expect({ calls: loop.runTurn.mock.calls.map(call => call[0]), queue: await command({ kind: "snapshot" }) }).toMatchObject({
        calls: directInputs,
        queue: { running: false, snapshot: { paused: true, rows: [
          { text: "after the turn", delivery: { state: "pending" } },
          { text: "second steer", delivery: { state: "pending" } },
        ] } },
      });

      expect(await command({ kind: "resume", generation })).toMatchObject({ ok: true });
      await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({
        running: false, snapshot: { paused: false, rows: [] },
      }));
      expect(loop.runTurn.mock.calls.map(([text]) => text)).toEqual([...directInputs, "second steer", "after the turn"]);
    } finally {
      metadata.resolve();
      running.resolve({ route: "chat", stopReason: "interrupted" });
      concurrent.resolve({ route: "chat", stopReason: "interrupted" });
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });

  it.each([
    ["rail", "end_turn"], ["pane", "end_turn"], ["rail", "interrupted"], ["pane", "interrupted"],
    ["rail", "unacknowledged"], ["pane", "unacknowledged"],
  ] as const)("steers a live %s turn and settles its after-turn row on %s", async (kind, outcome) => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const rail = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("8980a589-6913-4fa4-b0b4-c909ada6504d");
    const surface = kind === "pane" ? { kind: "terminal", tabId: "terminal:0c3589aa-02" } : undefined;
    const running = deferred<{ route: string; stopReason: string }>();
    const activation = new Set<() => void>();
    const selectedLoop = kind === "rail" ? rail : pane;
    const loop = Object.assign(selectedLoop, {
      hasActiveTurn: vi.fn(() => false),
      onTurnActivated: (listener: () => void) => {
        activation.add(listener);
        return () => { activation.delete(listener); };
      },
      queueGuidanceWithDisposition: vi.fn((_text: string, _receipt: { onInjected: () => void }) => "queued"),
    });
    loop.runTurn.mockReturnValueOnce(running.promise);
    loop.abortCurrentTurn.mockImplementation(() => {
      loop.hasActiveTurn.mockReturnValue(false);
      running.resolve({ route: "chat", stopReason: outcome === "unacknowledged" ? "end_turn" : "interrupted" });
    });
    register(rail, makeMainLoop(), true, makeSideChatStore(), makePanePool(() => pane));
    const send = handlers.get(CHANNELS.sidechat.send);
    const abort = handlers.get(CHANNELS.sidechat.abort);
    const queue = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !abort || !queue) throw new Error("Missing side chat handlers");
    const command = (input: ConversationInputCommand) => queue(event, input, loop.getSessionId()) as Promise<ConversationInputReply>;
    const requestId = "c6053b0b-36df-4912-adf4-d042cbb601e3";

    try {
      const first = send(event, { input: "original", sendRequestId: requestId, surface });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledOnce());
      const snapshot = await command({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error(snapshot.error);
      expect(snapshot.running).toBe(true);
      const { generation } = snapshot.snapshot;
      expect(await command({ kind: "add", generation, mode: "steer", text: "app input", appSource: "app:example" })).toEqual({
        ok: false, error: "invalid-input",
      });
      expect(await command({ kind: "add", generation, mode: "queue", text: "after the turn" })).toMatchObject({ ok: true });
      expect(await command({ kind: "add", generation, mode: "steer", text: "adjust the answer for alice@example.com" })).toMatchObject({ ok: true });
      expect(loop.queueGuidanceWithDisposition).not.toHaveBeenCalled();
      loop.hasActiveTurn.mockReturnValue(true);
      for (const listener of activation) listener();

      expect(loop.queueGuidanceWithDisposition).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^adjust the answer for /), expect.any(Object),
      );
      expect(loop.queueGuidanceWithDisposition.mock.calls[0]?.[0]).not.toContain("alice@example.com");
      await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({
        channel: CHANNELS.sidechat.stream, payload: expect.objectContaining({ type: "redact_notice", count: 1 }),
      })));
      expect(await command({ kind: "snapshot" })).toMatchObject({
        snapshot: { rows: [
          { text: "after the turn", delivery: { state: "pending" } },
          { text: "adjust the answer for alice@example.com", delivery: { state: "handed-off" } },
        ] },
      });
      const receipt = loop.queueGuidanceWithDisposition.mock.calls[0]?.[1];
      if (!receipt) throw new Error("Missing steering receipt");
      if (outcome === "unacknowledged") {
        expect(await command({ kind: "add", generation, mode: "steer", text: "second steer" })).toMatchObject({ ok: true });
        await abort(event, { sendRequestId: requestId });
        await first;
        expect(await command({ kind: "snapshot" })).toMatchObject({
          running: false, snapshot: { paused: true, rows: [
            { text: "after the turn" },
            { text: "adjust the answer for alice@example.com", delivery: { state: "pending" } },
            { text: "second steer", delivery: { state: "pending" } },
          ] },
        });
        expect(loop.runTurn).toHaveBeenCalledOnce();
        // The receipt owns only its original handoff, even if delivered late.
        receipt.onInjected();
        await command({ kind: "resume", generation });
        await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledTimes(3));
        const inputs = loop.runTurn.mock.calls.map(([text]) => text);
        expect(inputs[1]?.match(/adjust the answer for|second steer/g)).toEqual(["adjust the answer for", "second steer"]);
        expect(inputs[2]).toBe("after the turn");
        const displayFrames = sent.filter(frame => frame.channel === CHANNELS.sidechat.stream)
          .map(frame => frame.payload as ChatStreamEvent)
          .filter(frame => frame.type === "user_message" && frame.hostSubmitted);
        expect(displayFrames[0]?.text).toMatch(/^adjust the answer for [^\n]+\n\nsecond steer$/);
        expect(displayFrames[0]?.text).not.toContain("alice@example.com");
        await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({ running: false, snapshot: { paused: false, rows: [] } }));
        return;
      }
      receipt.onInjected();
      if (outcome === "interrupted") {
        await abort(event, { sendRequestId: requestId });
        await first;
        expect(await command({ kind: "snapshot" })).toMatchObject({
          snapshot: { paused: true, rows: [{ text: "after the turn" }] },
        });
        expect(loop.runTurn).toHaveBeenCalledOnce();
        await command({ kind: "resume", generation });
      } else {
        loop.hasActiveTurn.mockReturnValue(false);
        running.resolve({ route: "chat", stopReason: "end_turn" });
        await first;
      }
      await vi.waitFor(() => expect(loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["original", "after the turn"]));
      await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({ running: false, snapshot: { paused: false, rows: [] } }));
    } finally {
      running.resolve({ route: "chat", stopReason: "interrupted" });
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });
  it.each(["rail", "pane"] as const)("sends one typed %s draft after Stop and final persistence without resuming older rows", async kind => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const rail = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("8980a589-6913-4fa4-b0b4-c909ada6504d");
    const surface = kind === "pane" ? { kind: "terminal", tabId: "terminal:0c3589aa-02" } : undefined;
    const loop = kind === "rail" ? rail : pane;
    const running = deferred<{ route: string; stopReason: string }>();
    loop.runTurn.mockReturnValueOnce(running.promise);
    const metadata = deferred<void>();
    const store = makeSideChatStore();
    store.sessions.saveSessionMetadata.mockReturnValueOnce(metadata.promise);
    register(rail, makeMainLoop(), true, store, makePanePool(() => pane));
    const send = handlers.get(CHANNELS.sidechat.send);
    const abort = handlers.get(CHANNELS.sidechat.abort);
    const queue = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !abort || !queue) throw new Error("Missing side chat handlers");
    const command = (input: ConversationInputCommand, verifiedGesture = false) =>
      queue(event, input, loop.getSessionId(), verifiedGesture) as Promise<ConversationInputReply>;
    const sendRequestId = "c6053b0b-36df-4912-adf4-d042cbb601e3";
    try {
      const first = send(event, { input: "original", sendRequestId, surface, originSessionId: "11111111-2222-3333-4444-555555555555" });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledOnce());
      const snapshot = await command({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error(snapshot.error);
      const { generation } = snapshot.snapshot;
      expect(await command({ kind: "add", generation, mode: "queue", text: "older" })).toMatchObject({ ok: true });
      const stopping = abort(event, { sendRequestId });
      await vi.waitFor(() => expect(loop.abortCurrentTurn).toHaveBeenCalledOnce());
      expect(await command({ kind: "snapshot" })).toMatchObject({ stopping: true, running: true, snapshot: { paused: true } });
      const draft: ConversationInputCommand = { kind: "interrupt", generation, afterStop: true, ids: [], draft: { text: "next" } };
      expect(await command(draft)).toEqual({ ok: false, error: "user-keyboard-required" });
      expect(await command(draft, true)).toMatchObject({ ok: true, stopping: true, afterStopId: expect.any(String) });
      expect(await command(draft, true)).toEqual({ ok: false, error: "queue-blocked" });
      running.resolve({ route: "chat", stopReason: "interrupted" });
      await vi.waitFor(() => expect(store.sessions.saveSessionMetadata).toHaveBeenCalledOnce());
      expect(loop.runTurn).toHaveBeenCalledOnce();
      metadata.resolve();
      await Promise.all([first, stopping]);
      await vi.waitFor(async () => expect(await command({ kind: "snapshot" })).toMatchObject({
        running: false, snapshot: { paused: true, rows: [{ text: "older", delivery: { state: "pending" } }] },
      }));
      expect(loop.runTurn.mock.calls.map(([input]) => input)).toEqual(["original", "next"]);
      expect(loop.runTurn.mock.calls[1]?.at(-1)).toMatchObject({ inputOrigin: "user-keyboard" });
      expect(loop.abortCurrentTurn).toHaveBeenCalledOnce();
      expect((kind === "rail" ? pane : rail).runTurn).not.toHaveBeenCalled();
    } finally {
      metadata.resolve();
      running.resolve({ route: "chat", stopReason: "interrupted" });
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });

  it.each(["rail", "pane"] as const)("keeps accepted Send Now first while %s readiness changes", async kind => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const rail = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("8980a589-6913-4fa4-b0b4-c909ada6504d");
    const surface = kind === "pane" ? { kind: "terminal", tabId: "terminal:0c3589aa-02" } : undefined;
    const readiness = new Set<() => void>();
    const loop = Object.assign(kind === "rail" ? rail : pane, {
      hasActiveTurn: () => true,
      onProviderReadinessChanged: (listener: () => void) => {
        readiness.add(listener);
        return () => { readiness.delete(listener); };
      },
    });
    const running = deferred<{ route: string; stopReason: string }>();
    loop.runTurn.mockReturnValueOnce(running.promise);
    loop.abortCurrentTurn.mockImplementation(() => {
      loop.hasProvider.mockReturnValue(false);
      for (const listener of readiness) listener();
      running.resolve({ route: "chat", stopReason: "interrupted" });
    });
    register(rail, makeMainLoop(), false, makeSideChatStore(), makePanePool(() => pane));
    const send = handlers.get(CHANNELS.sidechat.send);
    const queue = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !queue) throw new Error("Missing side chat handlers");
    const command = (input: ConversationInputCommand, verifiedGesture = false) =>
      queue(event, input, loop.getSessionId(), verifiedGesture) as Promise<ConversationInputReply>;
    try {
      const first = send(event, { input: "original", surface });
      await vi.waitFor(() => expect(loop.runTurn).toHaveBeenCalledOnce());
      const snapshot = await command({ kind: "snapshot" });
      if (!snapshot.ok) throw new Error(snapshot.error);
      const { generation } = snapshot.snapshot;
      await command({ kind: "add", mode: "queue", text: "older", generation });
      const added = await command({ kind: "add", mode: "queue", text: "selected", generation });
      const selected = added.ok && added.snapshot.rows.find(row => row.text === "selected");
      if (!selected) throw new Error("Missing selected row");
      expect(await command({ kind: "interrupt", ids: [selected.id], generation }, true)).toMatchObject({ ok: true });
      await first;
      expect(loop.runTurn).toHaveBeenCalledOnce();
      loop.hasProvider.mockReturnValue(true);
      for (const listener of readiness) listener();
      await vi.waitFor(() => expect(loop.runTurn.mock.calls.map(([input]) => input)).toEqual(["original", "selected", "older"]));
    } finally {
      running.resolve({ route: "chat", stopReason: "interrupted" });
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });

  it("fences queued rail input across a reserved load and settles the new generation", async () => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const loop = makeSideLoop();
    const previous = loop.getSessionId();
    const next = "fbfd42d8-0931-47d9-8e01-6446bac2ef21";
    let epoch = 1;
    loop.getSessionEpoch = () => epoch;
    const loaded = deferred<void>();
    loop.loadSession.mockImplementationOnce(async () => {
      await loaded.promise;
      loop.getSessionId.mockReturnValue(next);
      epoch++;
      return true;
    });
    register(loop, makeMainLoop());
    const send = handlers.get(CHANNELS.sidechat.send);
    const load = handlers.get(CHANNELS.sidechat.load);
    const queue = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !load || !queue) throw new Error("Missing side chat handlers");
    try {
      await expect(send(event, { input: "previous turn" })).resolves.toMatchObject({ ok: true });
      const started = load(event, next);
      await vi.waitFor(() => expect(loop.loadSession).toHaveBeenCalledOnce());
      const snapshot = await queue(event, { kind: "snapshot" }, previous) as ConversationInputReply;
      if (!snapshot.ok) throw new Error(snapshot.error);
      const generation = snapshot.snapshot.generation;
      expect(await queue(event, { kind: "add", generation, mode: "queue", text: "old session row" }, previous))
        .toMatchObject({ ok: true, snapshot: { rows: [{ text: "old session row", delivery: { state: "pending" } }] } });
      await expect(send(event, { input: "cannot enter while loading" })).resolves.toMatchObject({ error: "streaming-active" });
      expect(loop.runTurn).toHaveBeenCalledOnce();
      loaded.resolve();
      await expect(started).resolves.toMatchObject({ ok: true, sessionId: next });
      expect(await queue(event, { kind: "snapshot" }, previous)).toMatchObject({ error: "session-changed" });
      const current = await queue(event, { kind: "snapshot" }, next) as ConversationInputReply;
      if (!current.ok) throw new Error(current.error);
      expect(current.snapshot.rows).toEqual([]);
      expect(current.snapshot.generation).not.toBe(generation);
      await queue(event, { kind: "add", generation: current.snapshot.generation, mode: "queue", text: "new session row" }, next);
      await vi.waitFor(() => expect(loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["previous turn", "new session row"]));
      expect(await queue(event, { kind: "snapshot" }, next)).toMatchObject({ ok: true, snapshot: { rows: [] } });
    } finally {
      loaded.resolve();
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId: loop.getSessionId() });
    }
  });

  it.each(["rail", "pane"] as const)("keeps an answerable approval on a %s holder across queue reattachment", async surfaceKind => {
    const owner = Object.assign(rendererContents(), { send: vi.fn() });
    const event = ev("file:///index.html", 1, owner);
    const rail = makeSideLoop();
    const pane = makeSideLoop();
    pane.getSessionId.mockReturnValue("8980a589-6913-4fa4-b0b4-c909ada6504d");
    const loop = surfaceKind === "rail" ? rail : pane;
    const pool = makePanePool(() => pane);
    const gate = new ApprovalGate(approvalSurfaceRegistry.resolve);
    const sessionId = loop.getSessionId();
    const requestId = `parked-${surfaceKind}`;
    const surface = surfaceKind === "pane" ? { kind: "terminal", tabId: "terminal:0c3589aa-02" } : undefined;
    register(rail, makeMainLoop(), false, makeSideChatStore(), pool, {}, gate);

    const send = handlers.get(CHANNELS.sidechat.send);
    const queueInput = handlers.get(CHANNELS.sidechat.queueInput);
    if (!send || !queueInput) throw new Error("Missing side chat handlers");
    const command = (value: ConversationInputCommand) =>
      queueInput(event, value, sessionId) as ConversationInputReply;
    let wait: ReturnType<ApprovalGate["requestAndWait"]> | undefined;
    try {
      await expect(send(event, { input: "establish holder", surface })).resolves.toMatchObject({ ok: true });
      const attached = await command({ kind: "snapshot" });
      if (!attached.ok) throw new Error(attached.error);
      const generation = attached.snapshot.generation;
      wait = gate.requestAndWait({
        id: requestId, sessionId, category: "tool", toolCategory: "write",
        toolName: "write_file", args: { path: "/workspace/project/action.txt" },
        reason: "write needs approval", source: "builtin", createdAt: Date.now(),
      });
      await vi.waitFor(() => expect(owner.send).toHaveBeenCalledWith(CHANNELS.approval.request, expect.any(Object)));
      expect(await command({ kind: "add", generation, mode: "queue", text: "after the card" })).toMatchObject({
        ok: true, held: true, snapshot: { rows: [{ text: "after the card", delivery: { state: "pending" } }] },
      });
      expect(loop.runTurn).toHaveBeenCalledTimes(1);
      const reattached = await command({ kind: "snapshot" });
      expect(reattached).toMatchObject({ ok: true, held: true, snapshot: { generation } });
      const [card] = gate.listPendingRendererRequests(testSurface(owner));
      expect(card?.id).toBe(requestId);
      expect(gate.resolveFromDesktopRenderer(card.id, {
        requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac,
      }, testSurface(owner))).toMatchObject({ choice: "allow-once" });
      await wait;
      await vi.waitFor(() => expect(loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["establish holder", "after the card"]));
      expect(await command({ kind: "snapshot" })).toMatchObject({ ok: true, held: false, snapshot: { generation, rows: [] } });
      expect(sent.filter(e => e.channel === CHANNELS.sidechat.stream
        && (e.payload as { hostSubmitted?: boolean }).hostSubmitted === true)).toHaveLength(1);
    } finally {
      gate.disposeAll();
      await wait;
      owner.emit("did-navigate");
      updateApprovalSurface({ kind: "release", sessionId });
    }
  });
});
