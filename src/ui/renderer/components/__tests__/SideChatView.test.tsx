// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { ConversationInputQueue } from "../../../../engine/conversation-input-queue.js";
import { cleanup, fireEvent, render, screen, act, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { SideChatView } from "../SideChatView.js";
import { BrowserCaptureControls } from "../browser-capture-controls.js";
import type { BrowserWorkspaceApi } from "../../../../shared/browser-workspace.js";
import type { ShellTask } from "../../../../shared/shell-tasks.js";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";
import type { AveApi } from "../../types.js";
import { ChatContextProvider, type ChatContextValue } from "../../context/ChatContext.js";
import { ApprovalSurfaceProvider } from "../../hooks/use-approval.js";
import { approvalRequest, approvalSurfaceStub, deferred, pasteComposerImage } from "../../../../../test/renderer/helpers.js";
import { pinPaneChatImageTarget } from "../../preview/composer-targets.js";
import { makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { getUsableContext } from "../../../../shared/context-budget.js";
import { CONVERSATION_INPUT_MAX_CHARS } from "../../../../shared/conversation-input-limits.js";
import { t } from "../../../../i18n/runtime.js";
import type { ApprovalRequest, AskUserQuestionRequest } from "../../types.js";
import { getShortcutSettings, setShortcutSettings } from "../../hooks/use-shortcuts.js";
import { clearComposerDrafts } from "../../state/composer-draft-store.js";
import { onReplyShown } from "../../onboarding/guide-signals.js";
import { deferStopHookRevision } from "../../../../__tests__/support/stop-hook-revision.js";

beforeEach(() => { vi.stubGlobal("ave", makeMockAveNamespace().ns); });
afterEach(() => { cleanup(); clearComposerDrafts(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

type SideChatApi = NonNullable<AveApi["sideChat"]>;

function makeApi() {
  const queue = new ConversationInputQueue();
  const queueListeners = new Set<Parameters<SideChatApi["onQueueUpdated"]>[0]>();
  let queueSessionId = "side-1";
  let running = false;
  let terminalCommand: string | undefined;
  let revision = 0;
  const queueState = () => ({ sessionId: queueSessionId, snapshot: queue.snapshot(), held: false, running, revision, ...(terminalCommand && { terminalCommand }) });
  const publishRunning = (value: boolean) => {
    if (running === value) return;
    running = value;
    revision++;
    for (const listener of queueListeners) listener(queueState());
  };
  // Two subscribers share the side stream — the transcript reducer and the message queue's drain — so the seam fans every
  // frame out to all of them, in subscription order, exactly as the preload channel does.
  const handlers = new Set<(e: ChatStreamEvent) => void>();
  const fallbackHandlers = new Set<(event: { from: string; to: string; streamId?: number }) => void>();
  const spies = {
    send: vi.fn<SideChatApi["send"]>(async () => ({ ok: true, result: {} })),
    load: vi.fn<SideChatApi["load"]>(),
    new: vi.fn(async () => ({ ok: true as const, sessionId: "side-2" })),
    abort: vi.fn(async () => {
      publishRunning(false);
      return { ok: true as const };
    }),
    listShellTasks: vi.fn(async (): Promise<ShellTask[]> => []),
    controlShellTask: vi.fn(async () => ({ ok: true as const, shellId: "side-command" })),
  };
  const api = {
    sideChat: {
      ...spies,
      queueInput: (async (command, sessionId) => {
        if (command.kind === "interrupt" && command.draft) {
          await spies.abort();
          await spies.send(command.draft.text);
        }
        return { ok: true, ...queueState(), sessionId };
      }) satisfies SideChatApi["queueInput"],
      onQueueUpdated: (listener: Parameters<SideChatApi["onQueueUpdated"]>[0]) => {
        queueListeners.add(listener);
        return () => { queueListeners.delete(listener); };
      },
      list: vi.fn(),
      onStream: (h: (e: ChatStreamEvent) => void) => {
        handlers.add(h);
        return () => {
          handlers.delete(h);
        };
      },
      onFallback: vi.fn((handler: (event: { from: string; to: string; streamId?: number }) => void) => {
        fallbackHandlers.add(handler);
        return () => { fallbackHandlers.delete(handler); };
      }),
    },
  } as unknown as AveApi;
  return {
    api,
    setCommand: (id?: string) => act(() => {
      terminalCommand = id;
      revision++;
      for (const listener of queueListeners) listener(queueState());
    }),
    publishRunning,
    emitFallback: (event: { from: string; to: string; streamId?: number }) => act(() => { for (const handler of fallbackHandlers) handler(event); }),
    dispatch: (e: ChatStreamEvent) => { for (const h of handlers) h(e); },
    emit: (e: ChatStreamEvent) => act(() => {
      if (e.type === "done" || e.type === "error") publishRunning(false);
      for (const h of handlers) h(e);
    }),
    acceptTurn: (streamId: number, sessionId = "side-1") => act(async () => {
      queueSessionId = sessionId;
      publishRunning(true);
      for (const h of handlers) h({
        type: "user_message", sessionId, streamId, sendRequestId: spies.send.mock.calls.at(-1)![3],
      });
    }),
    spies,
  };
}

function renderView(
  api: AveApi,
  chatContext?: Partial<ChatContextValue>,
  view?: Partial<React.ComponentProps<typeof SideChatView>>,
  sibling?: React.ReactNode,
) {
  return render(
    <TooltipProvider>
      <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
        {sibling}
        {chatContext ? (
          <ChatContextProvider value={chatContext as ChatContextValue}>
            <SideChatView api={api} {...view} />
          </ChatContextProvider>
        ) : <SideChatView api={api} {...view} />}
      </ApprovalSurfaceProvider>
    </TooltipProvider>,
  );
}

/** The side chat's own composer field and turn control, scoped to its view. */
function sideComposer() {
  const view = within(screen.getByTestId("side-chat-view"));
  return {
    textarea: view.getByTestId("composer-textarea") as HTMLTextAreaElement,
    sendButton: () => view.getByTestId("composer-send-button") as HTMLButtonElement,
    view,
  };
}

async function startTurn(text = "hello") {
  const { textarea, sendButton } = sideComposer();
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.click(sendButton());
  await act(async () => {});
}

describe("Terminal command input", () => {
  it("uses a shortcut or checkbox for just this command and forwards the original keyboard intent", async () => {
    const { api, acceptTurn, setCommand, spies } = makeApi();
    const side = api.sideChat;
    if (!side) throw new Error("Expected the side chat API");
    side.paneHistory = vi.fn(async () => ({ ok: true as const, sessionId: null, messages: [] }));
    const queueInput = vi.spyOn(side, "queueInput");
    const boundSurface = { kind: "terminal" as const, tabId: "pane", name: "Terminal", detail: null, detailTitle: null };
    renderView(api, { hasApiKey: true, settingsLoaded: true }, { boundSurface });
    await startTurn();
    await acceptTurn(1);
    const { textarea, view } = sideComposer();
    const name = t("sideChat.terminalCommandImmediate");
    expect(view.queryByRole("checkbox", { name })).toBeNull();
    const command = crypto.randomUUID();
    setCommand(command);
    const toggle = view.getByRole("checkbox", { name });
    expect(toggle.closest("label")?.querySelector("kbd")).toHaveClass("ml-auto", "h-4", "bg-kbd", "text-muted-foreground");
    expect(toggle).not.toBeChecked();
    const intent = { inputOrigin: "user-keyboard", token: crypto.randomUUID() };
    vi.stubGlobal("aveApi", { captureUserKeyboardIntent: () => intent });
    const submit = async (text: string, mode: "queue" | "immediate") => {
      fireEvent.change(textarea, { target: { value: text } });
      await act(async () => { fireEvent.keyDown(textarea, { key: "Enter" }); });
      expect(queueInput).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "add", text, terminalDelivery: { command, mode } }), "side-1", intent,
      );
    };
    await submit("after exit", "queue");
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    await submit("right away", "immediate");
    const settings = getShortcutSettings();
    try {
      act(() => setShortcutSettings({ ...settings, bindings: { "composer.toggleTerminalInput": "Control+Shift+Y" } }));
      fireEvent.keyDown(textarea, { key: "y", code: "KeyY", ctrlKey: true, shiftKey: true });
      expect(toggle).not.toBeChecked();
      fireEvent.keyDown(textarea, { key: "y", code: "KeyY", ctrlKey: true, shiftKey: true });
      expect(toggle).toBeChecked();
    } finally {
      act(() => setShortcutSettings(settings));
    }
    setCommand(crypto.randomUUID());
    expect(toggle).not.toBeChecked();
    setCommand();
    expect(view.queryByRole("checkbox", { name })).toBeNull();
    expect(spies.abort).not.toHaveBeenCalled();
  });
});

describe("SideChatView — New button gating during streaming", () => {
  it("shows the active stream's provider warning above its composer", async () => {
    const { api, acceptTurn, emitFallback } = makeApi();
    renderView(api);
    await startTurn();
    await acceptTurn(1);
    const event = { streamId: 1, from: "primary/model-a", to: "secondary/model-b" };
    emitFallback(event);
    const dock = within(screen.getByTestId("side-chat-composer-dock"));
    expect(dock.queryByTestId("status-toast-message")).not.toBeNull();
    const warning = dock.getByTestId("status-toast-message");
    const overlay = dock.getByTestId("status-bar-presence");
    expect(overlay.className).toContain("absolute");
    expect(overlay.className).toContain("bottom-full");
    expect(overlay.className).toContain("z-30");
    expect(warning).toHaveTextContent(t("useChatState.fallbackToast", event));
    expect(warning.compareDocumentPosition(dock.getByTestId("composer-textarea")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(["interrupt", "New"])("ignores retired fallbacks after %s and accepts the next turn", async (transition) => {
    const { api, acceptTurn, emitFallback, emit } = makeApi();
    renderView(api);
    await startTurn();
    await acceptTurn(1);
    if (transition === "interrupt") {
      fireEvent.keyDown(sideComposer().textarea, { key: "Escape" });
    } else {
      emit({ type: "done", streamId: 1 });
      fireEvent.click(screen.getByTestId("side-chat-new"));
    }
    await act(async () => {});
    const event = { streamId: 1, from: "primary/model-a", to: "secondary/model-b" };
    emitFallback(event);
    expect(screen.queryByTestId("status-toast-message")).toBeNull();
    await startTurn("next turn");
    await acceptTurn(2);
    emitFallback(event);
    expect(screen.queryByTestId("status-toast-message")).toBeNull();
    emitFallback({ ...event, streamId: 2 });
    expect(screen.getByTestId("status-toast-message")).toHaveTextContent(t("useChatState.fallbackToast", event));
  });

  it("shows a fallback only in the owning rail or pane composer", async () => {
    const { api, acceptTurn, emitFallback } = makeApi();
    api.sideChat!.paneHistory = vi.fn(async () => ({ ok: true as const, sessionId: null, messages: [] }));
    const rail = renderView(api);
    const railView = within(rail.container);
    await startTurn();
    await acceptTurn(1);
    const pane = renderView(api, undefined, {
      boundSurface: { kind: "terminal", tabId: "fallback-pane", name: "Terminal", detail: null, detailTitle: null },
    });
    const paneView = within(pane.container);
    await act(async () => {});
    fireEvent.change(paneView.getByTestId("composer-textarea"), { target: { value: "pane turn" } });
    fireEvent.click(paneView.getByTestId("composer-send-button"));
    await act(async () => {});
    await acceptTurn(2);
    const event = { from: "primary/model-a", to: "secondary/model-b" };
    emitFallback({ ...event, streamId: 1 });
    expect(within(railView.getByTestId("side-chat-composer-dock")).getByTestId("status-toast-message")).toHaveTextContent(t("useChatState.fallbackToast", event));
    expect(paneView.queryByTestId("status-toast-message")).toBeNull();
    emitFallback({ from: event.to, to: "secondary/model-c", streamId: 2 });
    expect(within(paneView.getByTestId("side-chat-composer-dock")).getByTestId("status-toast-message")).toHaveTextContent("secondary/model-c");
    expect(railView.getByTestId("status-toast-message")).not.toHaveTextContent("secondary/model-c");
  });

  it.each([
    { pendingStep: "capture", resetSucceeds: true },
    { pendingStep: "image save", resetSucceeds: true },
    { pendingStep: "capture", resetSucceeds: false },
  ] as const)("invalidates a pending $pendingStep when New starts (success: $resetSucceeds)", async ({ pendingStep, resetSucceeds }) => {
    const { api } = makeApi();
    const tabId = "browser:capture";
    const groupId = "pane:capture";
    const onSessionIdChange = vi.fn();
    const sideChat = api.sideChat;
    if (!sideChat) throw new Error("Expected the pane chat API");
    sideChat.paneHistory = vi.fn(async () => ({ ok: true as const, sessionId: "side-1", messages: [] }));
    const pendingNew = deferred<Awaited<ReturnType<typeof sideChat.endPaneChat>>>();
    const endPaneChat = vi.fn(() => pendingNew.promise);
    sideChat.endPaneChat = endPaneChat;
    const image = { ok: true as const, path: "/work/capture.png", dataUrl: "data:image/png;base64,aW1hZ2U=", mimeType: "image/png", width: 200, height: 100, bytes: 5 };
    const captureResult = { ok: true as const, value: { ...image, tabId, documentGeneration: 2, truncated: false } };
    const pendingCapture = deferred<typeof captureResult>();
    const pendingSave = deferred<typeof image>();
    const capture = vi.fn(async () => pendingStep === "capture" ? pendingCapture.promise : captureResult);
    const browser = { capture, getState: vi.fn(async () => ({ ok: true, value: { tabs: [{ tabId, documentGeneration: 2 }] } })) } as unknown as BrowserWorkspaceApi;
    const saveClipboardImage = vi.fn(async () => pendingStep === "image save" ? pendingSave.promise : image);
    const readImage = vi.fn(async () => image);
    const release = vi.fn(async () => ({ ok: true }));
    const { ns } = makeMockAveNamespace();
    vi.stubGlobal("ave", { ...ns, attach: { saveClipboardImage, readImage, release } });

    renderView(api, { hasApiKey: true, settingsLoaded: true }, {
      chatGroupId: groupId,
      boundSurface: { kind: "browser", tabId, name: "Browser", detail: null, detailTitle: null },
      onSessionIdChange,
    }, <BrowserCaptureControls api={browser} tabId={tabId} paneChatGroupId={groupId} />);
    await waitFor(() => expect(onSessionIdChange).toHaveBeenCalledWith("side-1"));
    const dock = screen.getByTestId("side-chat-composer-dock");
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 200, 100));
    vi.spyOn(document.body, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, window.innerWidth, window.innerHeight));
    const toolbar = screen.getByTestId("browser-capture-menu");
    fireEvent.pointerDown(toolbar, { button: 0, ctrlKey: false });
    await act(async () => { fireEvent.click(await screen.findByTestId("browser-capture-viewport")); });
    expect(capture).toHaveBeenCalledOnce();
    if (pendingStep === "image save") expect(saveClipboardImage).toHaveBeenCalledOnce();

    await act(async () => { fireEvent.click(screen.getByTestId("side-chat-new")); });
    expect(endPaneChat).toHaveBeenCalledExactlyOnceWith(tabId, "new");
    expect(screen.getByTestId("side-chat-composer-dock")).toBe(dock);
    expect(screen.getByTestId("browser-capture-menu")).toBe(toolbar);
    expect.soft(pinPaneChatImageTarget(groupId, () => true)).toBeNull();

    if (!resetSucceeds) {
      await act(async () => { pendingNew.resolve({ ok: false, error: "session-not-found" }); });
      expect(pinPaneChatImageTarget(groupId, () => true)).not.toBeNull();
    }
    await act(async () => {
      pendingCapture.resolve(captureResult);
      pendingSave.resolve(image);
    });
    if (resetSucceeds) {
      await act(async () => { pendingNew.resolve({ ok: true, sessionId: null }); });
      expect(pinPaneChatImageTarget(groupId, () => true)).not.toBeNull();
    }

    expect.soft(readImage).not.toHaveBeenCalled();
    expect.soft(sideComposer().textarea).toHaveValue("");
    expect.soft(within(dock).queryByTestId("attachment-chip")).toBeNull();
    if (pendingStep === "capture") expect(saveClipboardImage).not.toHaveBeenCalled();
    else expect(release).toHaveBeenCalledExactlyOnceWith([image.path]);
  });

  it("ignores fallback events without the active stream id", async () => {
    const { api, acceptTurn, emitFallback } = makeApi();
    renderView(api);
    await startTurn();
    await acceptTurn(3);
    const event = { from: "primary/model-a", to: "secondary/model-b" };
    emitFallback({ ...event, streamId: 4 });
    emitFallback(event);
    expect(screen.queryByTestId("status-toast-message")).toBeNull();
  });

  it("keeps a pane send running across a surface switch and restores its continuing transcript", async () => {
    const { api, emit, spies, acceptTurn } = makeApi();
    const reply = deferred<{ ok: true; result: Record<string, never> }>();
    spies.send.mockReturnValueOnce(reply.promise);
    api.sideChat!.paneHistory = vi.fn(async () => ({ ok: true as const, sessionId: null, messages: [] }));
    const boundSurface = { kind: "terminal" as const, tabId: "terminal-pane", name: "Terminal 1", detail: null, detailTitle: null };
    const first = renderView(api, { hasApiKey: true, settingsLoaded: true }, { boundSurface });
    await startTurn("continue on the terminal");
    await acceptTurn(1);
    emit({ type: "text_delta", streamId: 1, text: "before " });
    first.unmount();
    expect(spies.abort).not.toHaveBeenCalled();
    emit({ type: "text_delta", streamId: 1, text: "hidden " });
    const onSessionIdChange = vi.fn();
    renderView(api, { hasApiKey: true, settingsLoaded: true }, { boundSurface, onSessionIdChange });
    await waitFor(() => expect(api.sideChat!.paneHistory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId("side-chat-transcript")).toHaveTextContent("before hidden"));
    expect(onSessionIdChange).toHaveBeenCalledWith("side-1");
    emit({ type: "text_delta", streamId: 1, text: "after" });
    await waitFor(() => expect(screen.getByTestId("side-chat-transcript")).toHaveTextContent("before hidden after"));
    emit({ type: "done", streamId: 1 });
    await act(async () => { reply.resolve({ ok: true, result: {} }); });
  });

  it("opens commands directly by keyboard and stops a command in the side session", async () => {
    const { api, acceptTurn, spies } = makeApi();
    api.chatListShellTasks = vi.fn(async () => []);
    api.chatControlShellTask = vi.fn<AveApi["chatControlShellTask"]>(async () => ({ ok: true, shellId: "main-command" }));
    spies.listShellTasks.mockResolvedValue([{
      shellId: "side-command", command: "wait-for-side-work", startedAt: "", status: "running",
      backgrounded: true, canBackground: false, canStop: true, output: "", outputTruncated: false,
    }]);
    const user = userEvent.setup();
    renderView(api);
    await startTurn();
    await acceptTurn(1);

    const { view } = sideComposer();
    const row = within(view.getByTestId("side-chat-action-row"));
    const trigger = row.getByRole("button", { name: t("shellTasks.title") });
    expect(row.queryByTestId("composer-shortcuts-button")).not.toBeInTheDocument();
    trigger.focus();
    await user.keyboard("{Enter}");
    const panel = within(await screen.findByTestId("composer-shell-tasks-popover"));
    expect(await panel.findByText("wait-for-side-work")).toBeVisible();
    const stop = panel.getByRole("button", { name: t("shellTasks.stop") });
    if (document.activeElement !== stop) await user.keyboard("{Tab}");
    expect(stop).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(spies.listShellTasks).toHaveBeenCalledWith("side-1");
    expect(spies.controlShellTask).toHaveBeenCalledExactlyOnceWith("side-1", "stop", "side-command");
    expect(api.chatListShellTasks).not.toHaveBeenCalled();
    expect(api.chatControlShellTask).not.toHaveBeenCalled();
  });

  it("omits shortcut help and command controls until a side session exists", () => {
    const { api, spies } = makeApi();
    renderView(api);
    const { view } = sideComposer();
    expect(view.queryByTestId("composer-shortcuts-button")).not.toBeInTheDocument();
    expect(view.queryByTestId("composer-shell-tasks-button")).not.toBeInTheDocument();
    expect(spies.listShellTasks).not.toHaveBeenCalled();
  });

  it("shows the side session's active command count in its action row before opening the list", async () => {
    const { api, acceptTurn, spies } = makeApi();
    vi.stubGlobal("aveApi", { shellTasks: { list: vi.fn(async () => []), stop: vi.fn() } });
    spies.listShellTasks.mockResolvedValue([{
      shellId: "side-command", command: "wait-for-side-work", startedAt: "", status: "running",
      backgrounded: true, canBackground: false, canStop: true, output: "", outputTruncated: false,
    }]);
    renderView(api);
    await startTurn();
    await acceptTurn(1);
    const row = within(sideComposer().view.getByTestId("side-chat-action-row"));
    const trigger = await row.findByRole("button", { name: t("shellTasks.title") });
    await waitFor(() => expect(trigger).toHaveAccessibleDescription(t("shellTasks.runningCount", { count: 1 })));
    expect(trigger).toHaveTextContent(t("shellTasks.shortTitle"));
    expect(trigger).toHaveTextContent("1");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(spies.listShellTasks).toHaveBeenCalledWith("side-1");
  });

  it("sends Ctrl+B command controls through the side conversation API", async () => {
    const { api, acceptTurn, spies } = makeApi();
    const mainControl = vi.fn();
    api.chatControlShellTask = mainControl;
    renderView(api);
    await startTurn();
    await acceptTurn(1);
    fireEvent.keyDown(sideComposer().textarea, { key: "b", ctrlKey: true });
    await waitFor(() => expect(spies.controlShellTask).toHaveBeenCalledWith("side-1", "background", undefined));
    expect(mainControl).not.toHaveBeenCalled();
    expect(spies.listShellTasks).toHaveBeenCalledWith("side-1");
  });

  it("keeps its own context warning in its composer and compaction history in its transcript", async () => {
    const { api, emit, acceptTurn } = makeApi();
    renderView(api, { hasApiKey: true, settingsLoaded: true, llmContextWindow: 100_000, autoCompactEnabled: true, contextOverflowPct: 0.1 });
    await startTurn();
    await acceptTurn(1);
    emit({ type: "compact_notice", streamId: 1, removedMessages: 3, freedTokens: 100, estimatedAfter: getUsableContext(100_000) * 1.09, summary: "Side decisions" });
    const notice = screen.getByTestId("composer-context-notice");
    expect(notice.closest('[data-testid="side-chat-composer-dock"]')).not.toBeNull();
    expect(notice).toHaveTextContent("109%");
    expect(notice).toHaveAttribute("data-severity", "warning");
    expect(screen.getByTestId("summary-toast").closest('[data-testid="side-chat-transcript"]')).not.toBeNull();
    expect(screen.getAllByTestId("checkpoint-divider")).toHaveLength(1);
    emit({ type: "compact_notice", streamId: 1, removedMessages: 1, freedTokens: 100, estimatedAfter: 0 });
    expect(screen.queryByTestId("composer-context-notice")).toBeNull();
  });

  it("disables the New button while a turn is streaming", async () => {
    const { api, emit, acceptTurn } = makeApi();
    renderView(api);

    // Idle → New is enabled.
    const newBtn = screen.getByTestId("side-chat-new") as HTMLButtonElement;
    expect(newBtn.disabled).toBe(false);

    await startTurn();
    await acceptTurn(1);
    emit({ type: "text_delta", text: "streaming…", streamId: 1 });

    // Streaming → New is disabled (no mid-stream session swap).
    expect((screen.getByTestId("side-chat-new") as HTMLButtonElement).disabled).toBe(true);

    // Turn done → New is enabled again.
    emit({ type: "done", streamId: 1 });
    expect((screen.getByTestId("side-chat-new") as HTMLButtonElement).disabled).toBe(false);
  });

  it("uses the main runtime readiness gate before side-chat can send and preserves the draft", async () => {
    const { api, spies } = makeApi();
    const onOpenSettings = vi.fn();
    renderView(api, {
      hasApiKey: false,
      subscriptionUnavailableProvider: "codex",
      onOpenSettings,
    });

    const { textarea, sendButton, view } = sideComposer();
    fireEvent.change(textarea, { target: { value: "keep this draft" } });
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(spies.send).not.toHaveBeenCalled();
    expect(textarea.value).toBe("keep this draft");

    // The same no-credential chip the main dock shows, one click from settings.
    fireEvent.click(view.getByTestId("composer-subscription-runtime-chip"));
    const settings = await waitFor(() => {
      const button = document.querySelector<HTMLElement>('[data-testid="composer-api-key-chip:settings"]');
      expect(button).not.toBeNull();
      return button!;
    });
    fireEvent.click(settings);
    expect(onOpenSettings).toHaveBeenCalledWith("llm");
  });

  it("asks for a model and opens the model list instead of asking for a key", () => {
    const { api } = makeApi();
    const onChooseModel = vi.fn();
    renderView(api, { hasApiKey: false, activeChatModel: { kind: "none", reason: "no-model-selected" }, onChooseModel });

    const { textarea, view } = sideComposer();
    expect(textarea.placeholder).toBe(t("composerPlaceholder.modelMissing"));
    fireEvent.click(view.getByTestId("composer-model-needed-chip"));
    expect(onChooseModel).toHaveBeenCalledOnce();
  });

  it("names the settings file that cannot be read instead of asking for a provider or a key", () => {
    const { api } = makeApi();
    renderView(api, { hasApiKey: false, activeChatModel: { kind: "none", reason: "settings-not-read", path: "/home/example/.ave/config/ave-settings.json" } });

    const { textarea, view } = sideComposer();
    expect(textarea.placeholder).toBe(t("homePrivacy.settingsNotReadTitle"));
    expect(view.getByTestId("settings-not-read").textContent).toBe(t("be_conversationLoop.settingsNotRead", { path: "/home/example/.ave/config/ave-settings.json" }));
    expect(view.queryByTestId("composer-api-key-chip")).toBeNull();
  });

  it("closes the chip's popover before it opens Marketplace", async () => {
    const { api } = makeApi();
    const onOpenSettings = vi.fn();
    renderView(api, { hasApiKey: false, activeChatModel: { kind: "none", reason: "provider-withheld" }, onOpenSettings });

    fireEvent.click(sideComposer().view.getByTestId("composer-provider-withheld-chip"));
    fireEvent.click(await screen.findByTestId("composer-api-key-chip:marketplace"));
    expect(onOpenSettings).toHaveBeenCalledWith("marketplace");
    await waitFor(() => expect(screen.queryByTestId("composer-api-key-popover")).toBeNull());
  });

  it.each([["has no key", false], ["has a key", true]])(
    "opens the model list on Enter, sends nothing and keeps the text when the selected provider %s", async (_label, hasApiKey) => {
      const { api, spies } = makeApi();
      const onChooseModel = vi.fn();
      renderView(api, { hasApiKey, activeChatModel: { kind: "none", reason: "no-model-selected" }, onChooseModel });

      const { textarea } = sideComposer();
      fireEvent.change(textarea, { target: { value: "Keep this." } });
      fireEvent.keyDown(textarea, { key: "Enter" });
      await waitFor(() => expect(onChooseModel).toHaveBeenCalledOnce());
      expect(spies.send).not.toHaveBeenCalled();
      expect(textarea.value).toBe("Keep this.");
    });

  it("explains why a text-only model blocks Send until the image is removed", async () => {
    const { api } = makeApi();
    const llmModel = "text-model";
    renderView(api, {
      hasApiKey: true,
      llmVendor: "openai",
      llmModel,
      llmRouteModalities: { inputModalities: { input: ["text"], source: "provider-reported" } },
    });
    const { textarea, sendButton, view } = sideComposer();
    const hint = "composer-vision-unsupported-hint";
    fireEvent.change(textarea, { target: { value: "keep this draft" } });
    expect(sendButton()).toBeEnabled();
    expect(view.queryByTestId(hint)).toBeNull();

    pasteComposerImage(textarea);
    expect(await view.findByTestId(hint)).toHaveTextContent(t("app.visionNotSupported", { llmModel }));
    expect(sendButton()).toBeDisabled();

    fireEvent.click(view.getByTestId("attachment-chip-remove"));
    expect(view.queryByTestId(hint)).toBeNull();
    expect(sendButton()).toBeEnabled();
  });

  it("does not render token or cost estimates for a subscription side-chat runtime", async () => {
    const { api, emit, acceptTurn } = makeApi();
    renderView(api, { hasApiKey: true, usageAvailable: false });

    await startTurn();
    await acceptTurn(1);
    emit({ type: "assistant_round", text: "answer", stopReason: "end_turn", hasToolCalls: false, streamId: 1 } as ChatStreamEvent);
    emit({
      type: "turn_summary",
      turnDurationMs: 20,
      toolCount: 0,
      cumulativeToolMs: 0,
      tokensIn: 100,
      freshInputTokens: 90,
      tokensOut: 10,
      streamId: 1,
    } as ChatStreamEvent);
    emit({ type: "done", streamId: 1 });

    expect(screen.queryByTestId(TEST_IDS.tokenCostBadge)).toBeNull();
  });
});

describe("SideChatView — processing detail parity", () => {
  it("restores the focused side tool when its work group reopens", async () => {
    const { api, emit, acceptTurn } = makeApi();
    renderView(api, { processingDisplayLevel: "tools" });
    await startTurn("inspect");
    await acceptTurn(1);
    const tool = { groupId: "group", toolUseId: "inspect", name: "inspect", displayOrder: 0, streamId: 1 };
    emit({ ...tool, type: "tool_start" });
    emit({ ...tool, type: "tool_end", result: "ok" });
    emit({ type: "assistant_round", text: "answer", stopReason: "end_turn", hasToolCalls: false, streamId: 1 });
    emit({ type: "done", streamId: 1 });
    const work = within(await screen.findByTestId("work-group"));
    const toggle = work.getByRole("button");
    fireEvent.click(toggle);
    const button = () => within(work.getByTestId("tool-row-header")).getByRole("button");
    const before = button();
    before.focus();
    fireEvent.click(toggle);
    expect(before.isConnected).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(button()).toHaveFocus());
  });

  it("uses the shared tools-only policy without hiding the final answer", async () => {
    const { api, emit, acceptTurn } = makeApi();
    renderView(api, { processingDisplayLevel: "tools" });
    await startTurn("inspect");
    await acceptTurn(1);

    emit({ type: "reasoning_delta", text: "side reasoning", streamId: 1 });
    emit({ type: "text_delta", text: "side intermediate", streamId: 1 });
    emit({ type: "assistant_round", text: "side intermediate", stopReason: "tool_use", hasToolCalls: true, streamId: 1 });
    emit({ type: "tool_start", groupId: "side-group", toolUseId: "side-tool", name: "inspect", displayOrder: 0, streamId: 1 });
    emit({ type: "tool_end", groupId: "side-group", toolUseId: "side-tool", name: "inspect", displayOrder: 0, result: "ok", streamId: 1 });
    emit({ type: "text_delta", text: "side final", streamId: 1 });
    emit({ type: "assistant_round", text: "side final", stopReason: "end_turn", hasToolCalls: false, streamId: 1 });
    emit({ type: "done", streamId: 1 });

    const view = within(screen.getByTestId("side-chat-view"));
    expect(view.getByTestId("work-group")).toBeTruthy();
    expect(view.queryByText("side reasoning")).toBeNull();
    expect(view.queryByText("side intermediate")).toBeNull();
    expect(view.getByText("side final")).toBeTruthy();
  });
});

describe("SideChatView — the main composer's input system", () => {
  it("does not move an unbound rail draft into the saved chat selected from the sidebar", async () => {
    const { api, spies } = makeApi();
    const side = api.sideChat;
    if (!side) throw new Error("Expected the side chat API");
    vi.mocked(side.load).mockResolvedValueOnce({ ok: true, sessionId: "existing-side", messages: [] });
    const onSessionIdChange = vi.fn();
    const mounted = renderView(api, { hasApiKey: true }, { onSessionIdChange });
    const { textarea, view } = sideComposer();
    const { path, release } = pasteComposerImage(textarea);
    await view.findByTestId("attachment-chip");
    fireEvent.change(textarea, { target: { value: `${textarea.value}draft from the blank rail` } });
    await act(async () => {
      mounted.rerender(
        <TooltipProvider>
          <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
            <ChatContextProvider value={{ hasApiKey: true } as ChatContextValue}>
              <SideChatView api={api} onSessionIdChange={onSessionIdChange}
                openRequest={{ chatGroupId: "main", sessionId: "existing-side", nonce: 1001 }} />
            </ChatContextProvider>
          </ApprovalSurfaceProvider>
        </TooltipProvider>,
      );
    });
    expect(onSessionIdChange).toHaveBeenLastCalledWith("existing-side");
    expect(release).toHaveBeenCalledExactlyOnceWith([path]);
    const afterLoad = textarea.value;
    const hasChip = view.queryByTestId("attachment-chip") !== null;
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {});
    expect({ afterLoad, hasChip, sent: spies.send.mock.calls.map(call => [call[0], call[5]]) }).toEqual({
      afterLoad: "", hasChip: false, sent: [],
    });
  });

  it("discards the pane composer when New replaces a chat with no assigned session ID", async () => {
    const { api, spies } = makeApi();
    const side = api.sideChat;
    if (!side) throw new Error("Expected the side chat API");
    side.paneHistory = vi.fn<SideChatApi["paneHistory"]>(async () => ({ ok: true, sessionId: null, messages: [] }));
    side.endPaneChat = vi.fn<SideChatApi["endPaneChat"]>(async () => ({ ok: true, sessionId: null }));
    const boundSurface = { kind: "terminal" as const, tabId: "unbound-pane", name: "Terminal", detail: null, detailTitle: null };
    renderView(api, { hasApiKey: true }, { boundSurface });
    const { textarea, view } = sideComposer();
    const { path, release } = pasteComposerImage(textarea);
    await view.findByTestId("attachment-chip");
    fireEvent.change(textarea, { target: { value: `${textarea.value}old pane draft` } });
    await act(async () => { fireEvent.click(view.getByTestId("side-chat-new")); });
    expect(side.endPaneChat).toHaveBeenCalledWith(boundSurface.tabId, "new");
    const state = { text: textarea.value, chip: !!view.queryByTestId("attachment-chip"), releases: release.mock.calls.length };
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {});
    expect({ ...state, outgoing: spies.send.mock.calls.map(call => [call[0], call[1]?.length]) }).toEqual({
      text: "", chip: false, releases: 1, outgoing: [],
    });
    expect(release).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it.each(["rail", "pane"] as const)("keeps a clipboard image in flight when the first send binds the same composer (%s)", async surface => {
    const { api, spies, acceptTurn } = makeApi();
    const side = api.sideChat;
    if (!side) throw new Error("Expected the side chat API");
    side.paneHistory = vi.fn<SideChatApi["paneHistory"]>(async () => ({ ok: true, sessionId: null, messages: [] }));
    const boundSurface = surface === "pane" ? { kind: "terminal" as const, tabId: "first-bind", name: "Terminal", detail: null, detailTitle: null } : undefined;
    renderView(api, { hasApiKey: true }, { boundSurface });
    await startTurn("first side message");
    const { textarea, view } = sideComposer();
    fireEvent.change(textarea, { target: { value: "next draft" } });
    const file = new File(["image"], "clipboard.png", { type: "image/png" });
    const savedImage = { ok: true, path: "/tmp/next-draft-clipboard.png", mimeType: file.type,
      width: 1, height: 1, bytes: file.size, dataUrl: "data:image/png;base64,aW1hZ2U=" };
    const pending = deferred<typeof savedImage>();
    const release = vi.fn(async () => ({ ok: true }));
    const saveClipboardImage = vi.fn(() => pending.promise);
    Object.assign(window.ave, { attach: { ...window.ave.attach, release, saveClipboardImage } });
    fireEvent.paste(textarea, { clipboardData: {
      files: [file],
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
    } });
    await waitFor(() => expect(saveClipboardImage).toHaveBeenCalledOnce());
    await acceptTurn(1);
    await act(async () => { pending.resolve(savedImage); });
    expect(spies.send.mock.calls.map(([text]) => text)).toEqual(["first side message"]);
    expect(textarea.value).toContain("next draft");
    expect(textarea.value).toContain("[Image #1]");
    expect(view.getByTestId("attachment-chip")).toBeVisible();
    expect(release).not.toHaveBeenCalled();
  });

  it("sends an unbound composer's first message once when it acquires a session", async () => {
    const { api, spies, acceptTurn } = makeApi();
    const onSessionIdChange = vi.fn();
    renderView(api, { hasApiKey: true }, { onSessionIdChange });
    const { textarea } = sideComposer();
    fireEvent.change(textarea, { target: { value: "first side message" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("");
    fireEvent.change(textarea, { target: { value: "next unsent draft" } });
    await acceptTurn(1);
    expect(onSessionIdChange).toHaveBeenLastCalledWith("side-1");
    expect(spies.send.mock.calls.map(([text]) => text)).toEqual(["first side message"]);
    expect(textarea.value).toBe("next unsent draft");
  });

  it("keeps a pasted image in the composer and says that it can be sent after the response", async () => {
    const { api, acceptTurn } = makeApi();
    renderView(api, { hasApiKey: true });
    await startTurn("side turn");
    await acceptTurn(1);
    const { textarea, view } = sideComposer();
    const { release, path } = pasteComposerImage(textarea);
    await view.findByTestId("attachment-chip");
    const original = textarea.value;
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", altKey: true }); });
    expect(view.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.attachmentAfterResponse"));
    expect(textarea.value).toBe(original);
    expect(view.getByTestId("attachment-chip")).toBeVisible();
    expect(release).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(textarea, { target: { value: "" } }); });
    expect(release).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it("shows the live count and disables Send while a mid-turn draft is over the limit", async () => {
    const { api, acceptTurn } = makeApi();
    renderView(api, { hasApiKey: true });
    await startTurn("side turn");
    await acceptTurn(1);
    const { textarea, view } = sideComposer();
    await act(async () => { fireEvent.change(textarea, { target: { value: "x".repeat(CONVERSATION_INPUT_MAX_CHARS + 1) } }); });

    const count = t("messageQueuePanel.tooLongCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") });
    expect(view.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(view.getByTestId("message-queue-notice-count")).toHaveTextContent(t("messageQueuePanel.draftCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") }));
    expect(view.getByTestId("composer-send-button")).toBeDisabled();
    expect(view.getByTestId("composer-send-button").parentElement).toHaveAttribute("title", count);

    await act(async () => { fireEvent.change(textarea, { target: { value: "short" } }); });
    expect(view.queryByTestId("message-queue-notice")).toBeNull();
    expect(view.getByTestId("composer-send-button")).toBeEnabled();
  });

  it("keeps Korean words whole in the empty side chat text", () => {
    const { api } = makeApi();
    renderView(api);
    expect(screen.getByTestId("side-chat-empty")).toHaveClass("break-keep");
    expect(screen.getByTestId("side-chat-empty")).toHaveTextContent(t("chatPreviewRail.sideChat.empty"));
  });

  it.each(["rail", "pane"] as const)("isolates a recovered draft when New replaces the %s chat", async (surface) => {
    const { api, acceptTurn, emit, spies } = makeApi();
    const side = api.sideChat;
    const enqueue = side?.queueInput;
    if (!side || !enqueue) throw new Error("Expected the side queue API");
    side.queueInput = vi.fn<typeof enqueue>(async (command, sessionId, intent) =>
      command.kind === "add"
        ? { ok: false, error: "invalid-input" }
        : enqueue(command, sessionId, intent));
    const boundSurface = surface === "pane"
      ? { kind: "terminal" as const, tabId: "draft-pane", name: "Terminal", detail: null, detailTitle: null }
      : undefined;
    if (boundSurface) {
      side.paneHistory = vi.fn<SideChatApi["paneHistory"]>(async () => ({ ok: true, sessionId: null, messages: [] }));
      side.endPaneChat = vi.fn<SideChatApi["endPaneChat"]>(async () => ({ ok: true, sessionId: null }));
    }
    const onSessionIdChange = vi.fn();
    const props = { boundSurface, onSessionIdChange };
    const mounted = renderView(api, { hasApiKey: true }, props);
    await startTurn("turn in A");
    await acceptTurn(1);
    const { textarea, view } = sideComposer();
    const text = "Draft for A";
    fireEvent.change(textarea, { target: { value: text } });
    fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
    const restore = await view.findByRole("button", { name: t("messageQueuePanel.restoreDraft") });
    expect(side.queueInput).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "add", mode: "queue", text }), "side-1", expect.objectContaining({ inputOrigin: "user-keyboard" }),
    );
    expect(textarea.value).toBe("");
    fireEvent.click(restore);
    expect(textarea.value).toBe(text);
    const { release, path } = pasteComposerImage(textarea);
    await view.findByTestId("attachment-chip");
    expect(release).not.toHaveBeenCalled();
    emit({ type: "done", streamId: 1 });

    await act(async () => { fireEvent.click(view.getByTestId("side-chat-new")); });
    if (boundSurface) expect(side.endPaneChat).toHaveBeenCalledWith(boundSurface.tabId, "new");
    else expect(onSessionIdChange).toHaveBeenLastCalledWith("side-2");
    const previousText = textarea.value;
    const previousChip = view.queryByTestId("attachment-chip") !== null;
    const releasesAtSwitch = release.mock.calls.length;
    await startTurn(`${previousText}New draft`);
    const outgoing = spies.send.mock.calls.at(-1);
    expect({
      previousText,
      previousChip,
      releasesAtSwitch,
      outgoing: outgoing?.slice(0, 2),
      target: outgoing?.[5],
    }).toEqual({
      previousText: "",
      previousChip: false,
      releasesAtSwitch: 1,
      outgoing: ["New draft", []],
      target: boundSurface ? undefined : "side-2",
    });

    if (boundSurface) {
      await acceptTurn(2, "side-2");
      emit({ type: "done", streamId: 2 });
      await startTurn("Follow-up in B");
      expect(spies.send.mock.calls.at(-1)).toEqual([
        "Follow-up in B", [], undefined, expect.any(String),
        { kind: boundSurface.kind, tabId: boundSurface.tabId }, "side-2", expect.anything(),
      ]);
    } else {
      fireEvent.change(textarea, { target: { value: "Unsent draft in B" } });
      vi.mocked(side.load).mockResolvedValueOnce({ ok: true, sessionId: "side-1", messages: [] });
      await act(async () => {
        mounted.rerender(
          <TooltipProvider>
            <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
              <ChatContextProvider value={{ hasApiKey: true } as ChatContextValue}>
                <SideChatView api={api} {...props} openRequest={{ chatGroupId: "main", sessionId: "side-1", nonce: 1 }} />
              </ChatContextProvider>
            </ApprovalSurfaceProvider>
          </TooltipProvider>,
        );
      });
      expect(onSessionIdChange).toHaveBeenLastCalledWith("side-1");
      expect(textarea.value.trim()).toBe(text);
      expect(view.queryByTestId("attachment-chip")).toBeNull();
    }
    mounted.unmount();
    expect(release).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it("releases a clipboard image whose save completes after the rail changes session", async () => {
    const { api, acceptTurn, emit } = makeApi();
    renderView(api, { hasApiKey: true });
    await startTurn("turn in A");
    await acceptTurn(1);
    emit({ type: "done", streamId: 1 });
    const { textarea, view } = sideComposer();
    const { path, release } = pasteComposerImage(textarea);
    const save = vi.mocked(window.ave.attach.saveClipboardImage);
    const saved = deferred<Awaited<ReturnType<typeof save>>>();
    save.mockReturnValueOnce(saved.promise);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    await act(async () => { fireEvent.click(view.getByTestId("side-chat-new")); });
    await act(async () => {
      saved.resolve({
        ok: true, path, mimeType: "image/png", width: 1, height: 1, bytes: 5, dataUrl: "data:image/png;base64,aW1hZ2U=",
      });
    });
    expect(textarea.value).toBe("");
    expect(view.queryByTestId("attachment-chip")).toBeNull();
    expect(release).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it("recalls the side conversation's earlier prompt with ArrowUp", async () => {
    const { api } = makeApi();
    renderView(api);
    await startTurn("side prompt one");
    const { textarea } = sideComposer();
    expect(textarea.value).toBe("");
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("side prompt one");
  });

  it("renders the shared composer at the side surface, inside the shared frame", () => {
    const { api } = makeApi();
    renderView(api);
    const { textarea, view } = sideComposer();
    expect(textarea.getAttribute("data-composer-surface")).toBe("side");
    expect(textarea.className).toContain("max-h-[112px]");
    expect(textarea.className).toContain("text-body-sm");
    expect(textarea.className).toContain("text-input-bar-foreground");
    // One line at rest on both surfaces — the shared field, not a per-surface copy.
    expect(textarea.getAttribute("rows")).toBe("1");
    expect(textarea.hasAttribute("data-tour-anchor")).toBe(false);
    expect(view.getByTestId("composer-frame")).toBeTruthy();
    expect(view.getByTestId("iab-attach-button")).toBeTruthy();
  });

  it("interrupts the running turn on ⌘⏎: abort settles first, then the new send goes out", async () => {
    const { api, emit, spies, acceptTurn } = makeApi();
    renderView(api);
    const { textarea } = sideComposer();

    await startTurn("first");
    await acceptTurn(1);
    emit({ type: "text_delta", text: "working…", streamId: 1 });

    fireEvent.change(textarea, { target: { value: "now instead" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(spies.send).toHaveBeenCalledTimes(2));
    expect(spies.abort).toHaveBeenCalledTimes(1);
    expect(spies.abort.mock.invocationCallOrder[0]).toBeLessThan(spies.send.mock.invocationCallOrder[1]);
    expect(spies.send.mock.calls[1][0]).toBe("now instead");
    expect(textarea.value).toBe("");
  });

  it("on a Mac, ⌘⏎ interrupts and sends while ⌃⏎ does nothing", async () => {
    // The case above runs as a non-Mac renderer; this one pins the Mac wiring of the same registry row.
    const keyboard = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh; Intel Mac OS X 10_15_7");
    try {
      const { api, emit, spies, acceptTurn } = makeApi();
      renderView(api);
      const { textarea } = sideComposer();

      await startTurn("first");
      await acceptTurn(1);
      emit({ type: "text_delta", text: "working…", streamId: 1 });

      fireEvent.change(textarea, { target: { value: "now instead" } });
      fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
      await act(async () => { await Promise.resolve(); });
      expect(spies.send).toHaveBeenCalledTimes(1);
      expect(spies.abort).not.toHaveBeenCalled();

      fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
      await waitFor(() => expect(spies.send).toHaveBeenCalledTimes(2));
      expect(spies.abort).toHaveBeenCalledTimes(1);
      expect(spies.send.mock.calls[1][0]).toBe("now instead");
    } finally {
      keyboard.mockRestore();
    }
  });

  it("aborts the running turn on Esc inside the field when nothing is queued", async () => {
    const { api, emit, spies, acceptTurn } = makeApi();
    renderView(api);
    const { textarea } = sideComposer();

    await startTurn("first");
    await acceptTurn(1);
    emit({ type: "text_delta", text: "working…", streamId: 1 });

    fireEvent.keyDown(textarea, { key: "Escape" });
    await waitFor(() => expect(spies.abort).toHaveBeenCalledTimes(1));
    expect(spies.send).toHaveBeenCalledTimes(1);
  });

  it("does not send an Enter that commits an IME composition", () => {
    const { api, spies } = makeApi();
    renderView(api);
    const { textarea } = sideComposer();

    fireEvent.change(textarea, { target: { value: "한글" } });
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(spies.send).not.toHaveBeenCalled();
    expect(textarea.value).toBe("한글");
  });

  it.each(["rail", "pane"] as const)("switches the %s turn control from Stop to Send for an attachment or text", async surface => {
    const { api, emit, acceptTurn } = makeApi();
    const boundSurface = surface === "pane"
      ? { kind: "terminal" as const, tabId: "terminal:fixture", name: "Shell", detail: null, detailTitle: null }
      : undefined;
    if (boundSurface) {
      const sideChat = api.sideChat;
      if (!sideChat) throw new Error("Missing side chat API");
      sideChat.paneHistory = vi.fn(async () => ({ ok: true as const, sessionId: null, messages: [] }));
    }
    renderView(api, undefined, { boundSurface });
    await act(async () => {});
    const { textarea, view } = sideComposer();

    await startTurn("first");
    await acceptTurn(1);
    emit({ type: "text_delta", text: "working…", streamId: 1 });
    expect(view.getByTestId("composer-cancel-button")).toBeVisible();
    pasteComposerImage(textarea);
    await view.findByTestId("attachment-chip");
    expect(view.queryByTestId("composer-cancel-button")).toBeNull();
    expect(view.getByTestId("composer-send-button")).toBeVisible();
    fireEvent.click(view.getByTestId("attachment-chip-remove"));
    expect(view.getByTestId("composer-cancel-button")).toBeVisible();
    fireEvent.change(textarea, { target: { value: "next question" } });
    expect(view.queryByTestId("composer-cancel-button")).toBeNull();
    expect(view.getByTestId("composer-send-button")).toBeVisible();

    emit({ type: "done", streamId: 1 });
    expect(view.queryByTestId("composer-cancel-button")).toBeNull();
    expect(view.getByTestId("composer-send-button")).toBeVisible();
    expect(textarea.value).toBe("next question");
  });
});

describe("SideChatView — the conversation a side chat belongs to", () => {
  it("sends the tile's conversation with the turn, so the host can record the parentage", async () => {
    const { api, spies } = makeApi();
    renderView(api, { currentSessionId: "parent-session", hasApiKey: true });
    await startTurn("hello");
    // A rail side chat is bound to no pane, so its turn names no tab.
    expect(spies.send).toHaveBeenCalledWith("hello", expect.anything(), "parent-session", expect.any(String), undefined, undefined, {
      inputOrigin: "user-keyboard", userIntent: expect.objectContaining({ inputOrigin: "user-keyboard" }),
    });
  });

  it("tells the window its conversation list is stale once the turn settles", async () => {
    const { api } = makeApi();
    const onSessionsChanged = vi.fn();
    renderView(api, { currentSessionId: "parent-session", hasApiKey: true }, { onSessionsChanged });
    await startTurn("hello");
    await waitFor(() => expect(onSessionsChanged).toHaveBeenCalled());
  });

  it("loads the side chat a sidebar row asked for, once per request", async () => {
    const { api } = makeApi();
    const load = api.sideChat!.load as ReturnType<typeof vi.fn>;
    load.mockResolvedValue({ ok: true, sessionId: "side-9", messages: [] });
    const request = { chatGroupId: "main", sessionId: "side-9", nonce: 1 };
    const { rerender } = renderView(api, undefined, { openRequest: request });
    await waitFor(() => expect(load).toHaveBeenCalledWith("side-9"));

    // The same request re-delivered is the same ask, not a second one.
    await act(async () => {
      rerender(
        <TooltipProvider>
          <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
            <SideChatView api={api} openRequest={request} />
          </ApprovalSurfaceProvider>
        </TooltipProvider>,
      );
    });
    expect(load).toHaveBeenCalledTimes(1);

    // A fresh nonce is a fresh ask, even for the side chat already shown.
    await act(async () => {
      rerender(
        <TooltipProvider>
          <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
            <SideChatView api={api} openRequest={{ ...request, nonce: 2 }} />
          </ApprovalSurfaceProvider>
        </TooltipProvider>,
      );
    });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });
});

describe("SideChatView — text another surface asks it to attach", () => {
  it("puts the folder view's path into the draft once, even when the view remounts", async () => {
    const { api } = makeApi();
    const load = api.sideChat!.load as ReturnType<typeof vi.fn>;
    // Nonces rise across the window; this suite's start well above any earlier request.
    const request = { chatGroupId: "main", attachText: "`/work/app/src/index.ts`", nonce: 10_001 };
    const first = renderView(api, { hasApiKey: true }, { chatGroupId: "main", openRequest: request });
    // The same pasted-text attachment a terminal block makes through `attachToComposer`.
    await waitFor(() => expect(sideComposer().textarea.value).toMatch(/^\[Pasted text #1 /));
    expect(load).not.toHaveBeenCalled();
    first.unmount();

    // Closing and reopening the side-chat tab remounts the view with the same request: nothing is attached twice.
    renderView(api, { hasApiKey: true }, { chatGroupId: "main", openRequest: request });
    await act(async () => {});
    expect(sideComposer().textarea.value).toBe("");
  });
});

describe("SideChatView — the cards its own turn parks", () => {
  /** The side channel plus the window-wide question channel, as the panel subscribes to it. */
  function makeAskApi() {
    const base = makeApi();
    const askHandlers = new Set<(req: AskUserQuestionRequest) => void>();
    const load = base.api.sideChat!.load as ReturnType<typeof vi.fn>;
    load.mockResolvedValue({ ok: true, sessionId: "side-9", messages: [] });
    const api = {
      ...base.api,
      onAskUserQuestion: (h: (req: AskUserQuestionRequest) => void) => {
        askHandlers.add(h);
        return () => { askHandlers.delete(h); };
      },
      onAskUserQuestionTimeout: () => () => {},
      respondAskUserQuestion: vi.fn(async () => ({ ok: true })),
    } as unknown as AveApi;
    return {
      ...base,
      api,
      dispatchAsk: (req: AskUserQuestionRequest) => { for (const h of askHandlers) h(req); },
      ask: (req: AskUserQuestionRequest) => act(() => { for (const h of askHandlers) h(req); }),
    };
  }
  const question = (sessionId: string): AskUserQuestionRequest => ({
    id: `ask-${sessionId}`,
    sessionId,
    questions: [{ question: "어느 형식으로 정리할까요?", choices: ["표", "목록"] }],
    createdAt: Date.now(),
  });
  const openRequest = { chatGroupId: "main", sessionId: "side-9", nonce: 1 };

  function renderSurface(
    api: AveApi,
    surface = approvalSurfaceStub(),
    shown = true,
    view: Partial<React.ComponentProps<typeof SideChatView>> = {},
  ) {
    const publishSideChatSurface = vi.fn();
    const chatContext = { hasApiKey: true, publishSideChatSurface } as unknown as ChatContextValue;
    const tree = (visible: boolean, props = view) => (
      <TooltipProvider>
        <ApprovalSurfaceProvider value={surface}>
          <ChatContextProvider value={chatContext}>
            <SideChatView api={api} openRequest={openRequest} shown={visible} {...props} />
          </ChatContextProvider>
        </ApprovalSurfaceProvider>
      </TooltipProvider>
    );
    const result = render(tree(shown));
    return {
      ...result,
      publishSideChatSurface,
      show: (visible: boolean) => act(() => { result.rerender(tree(visible)); }),
      update: (props: Partial<React.ComponentProps<typeof SideChatView>>) =>
        act(() => { result.rerender(tree(shown, { ...view, ...props })); }),
    };
  }

  it("binds a default first pending send and captures its question and approval before React commits", async () => {
    const { api, dispatch, dispatchAsk, spies } = makeAskApi();
    const turn = deferred<{ ok: true; result: {} }>();
    spies.send.mockReturnValueOnce(turn.promise);
    let settled = false;
    void turn.promise.then(() => { settled = true; });
    const surface = approvalSurfaceStub();
    const onSessionIdChange = vi.fn((id: string) => {
      expect(surface.claims.ownerOf(id)).toBe(`side-chat:${id}`);
      // A question raised inside the panel notification is in the same stack as the prelude, before the hook's session state has
      // committed.
      dispatchAsk(question(id));
    });
    const { publishSideChatSurface } = renderSurface(api, surface, true, {
      openRequest: undefined,
      onSessionIdChange,
    });
    await startTurn("hello");
    expect(api.sideChat!.load).not.toHaveBeenCalled();
    expect(surface.claims.ownerOf("side-live")).toBeNull();
    expect(onSessionIdChange).not.toHaveBeenCalled();

    await act(async () => {
      dispatch({ type: "user_message", text: "hello", messageId: "row-live", sessionId: "side-live", streamId: 1, sendRequestId: spies.send.mock.calls.at(-1)![3] });
      expect(onSessionIdChange).toHaveBeenCalledExactlyOnceWith("side-live");
      expect(surface.claims.ownerOf("side-live")).toBe("side-chat:side-live");
      expect(surface.claims.ownerOf("parent-session")).toBeNull();
      expect(surface.claims.ownerOf("child-session")).toBeNull();
      expect(publishSideChatSurface).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: "side-live" }));
      expect(screen.queryByTestId(TEST_IDS.questionOverlay)).toBeNull();
      expect(screen.queryByTestId(TEST_IDS.approvalDock)).toBeNull();
      surface.queue = [
        approvalRequest({ id: "own-approval", sessionId: "side-live" }) as unknown as ApprovalRequest,
        approvalRequest({ id: "parent-approval", sessionId: "parent-session" }) as unknown as ApprovalRequest,
        approvalRequest({ id: "child-approval", sessionId: "child-session" }) as unknown as ApprovalRequest,
      ];
      dispatchAsk(question("parent-session"));
      dispatchAsk(question("child-session"));
      const version = surface.claims.readVersion();
      dispatch({ type: "user_message", text: "hello", sessionId: "side-live", streamId: 1, sendRequestId: spies.send.mock.calls.at(-1)![3] });
      expect(surface.claims.readVersion()).toBe(version);
      expect(onSessionIdChange).toHaveBeenCalledTimes(1);
    });
    const view = within(screen.getByTestId("side-chat-view"));
    expect(view.getAllByTestId(TEST_IDS.questionOverlay)).toHaveLength(1);
    expect(view.getAllByTestId(TEST_IDS.approvalDock)).toHaveLength(1);
    expect(view.getByTestId(TEST_IDS.approvalDock).getAttribute("data-approval-request-id")).toBe("own-approval");
    expect(view.queryByTestId(TEST_IDS.approvalDockQueueDepth)).toBeNull();
    expect(view.getAllByText("hello")).toHaveLength(1);
    const published = publishSideChatSurface.mock.calls.at(-1)![0] as { askQuestions: AskUserQuestionRequest[] };
    expect(published.askQuestions.map((request) => request.id)).toEqual(["ask-side-live"]);
    // The turn is running: the side chat says so, and its parent's row reads as working from it.
    expect(publishSideChatSurface).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "side-live", streaming: true }));
    expect(settled).toBe(false);

    await act(async () => {
      dispatch({ type: "done", streamId: 1 });
      turn.resolve({ ok: true, result: {} });
      await turn.promise;
    });
    expect(publishSideChatSurface).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "side-live", streaming: false }));
    expect(settled).toBe(true);
    expect(onSessionIdChange).toHaveBeenCalledTimes(1);
  });

  it("releases the previous claim before reporting a new or loaded session and releases the last claim on unmount", async () => {
    const { api, spies } = makeAskApi();
    const surface = approvalSurfaceStub();
    const bindings: Array<{ sessionId: string; owner: string | null; previousOwner: string | null }> = [];
    let previousSessionId = "unbound";
    const onSessionIdChange = vi.fn((sessionId: string) => {
      bindings.push({
        sessionId,
        owner: surface.claims.ownerOf(sessionId),
        previousOwner: surface.claims.ownerOf(previousSessionId),
      });
      previousSessionId = sessionId;
    });
    const view = renderSurface(api, surface, true, { onSessionIdChange });
    await act(async () => {});
    expect(bindings).toEqual([{ sessionId: "side-9", owner: "side-chat:side-9", previousOwner: null }]);

    await act(async () => { fireEvent.click(screen.getByTestId("side-chat-new")); });
    expect(spies.new).toHaveBeenCalledTimes(1);
    expect(surface.claims.ownerOf("side-9")).toBeNull();
    expect(surface.claims.ownerOf("side-2")).toBe("side-chat:side-2");
    (api.sideChat!.load as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, sessionId: "side-loaded", messages: [] });
    await view.update({ openRequest: { chatGroupId: "main", sessionId: "side-loaded", nonce: 2 } });
    await act(async () => {});
    expect(bindings).toEqual([
      { sessionId: "side-9", owner: "side-chat:side-9", previousOwner: null },
      { sessionId: "side-2", owner: "side-chat:side-2", previousOwner: null },
      { sessionId: "side-loaded", owner: "side-chat:side-loaded", previousOwner: null },
    ]);
    expect(surface.claims.ownerOf("side-2")).toBeNull();
    const calls = onSessionIdChange.mock.calls.length;
    view.unmount();
    expect(surface.claims.ownerOf("side-loaded")).toBeNull();
    expect(onSessionIdChange).toHaveBeenCalledTimes(calls);
    expect(onSessionIdChange).toHaveBeenLastCalledWith("side-loaded");
  });

  it.each(["new", "load"] as const)("keeps pending questions scoped to the current session after %s", async (transition) => {
    const { api, emit, ask, spies } = makeAskApi();
    const surface = approvalSurfaceStub();
    const view = renderSurface(api, surface, true, { openRequest: undefined });
    await startTurn();
    emit({ type: "user_message", sessionId: "side-live", streamId: 1, sendRequestId: spies.send.mock.calls.at(-1)![3] });
    ask(question("side-live"));
    emit({ type: "done", streamId: 1 });
    expect(screen.getAllByTestId(TEST_IDS.questionOverlay)).toHaveLength(1);

    const nextSessionId = transition === "new" ? "side-2" : "side-loaded";
    if (transition === "new") {
      await act(async () => { fireEvent.click(screen.getByTestId("side-chat-new")); });
    } else {
      (api.sideChat!.load as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, sessionId: nextSessionId, messages: [] });
      await view.update({ openRequest: { chatGroupId: "main", sessionId: nextSessionId, nonce: 1 } });
    }
    expect(surface.claims.ownerOf("side-live")).toBeNull();
    expect(surface.claims.ownerOf(nextSessionId)).toBe(`side-chat:${nextSessionId}`);
    expect(screen.queryByTestId(TEST_IDS.questionOverlay)).toBeNull();
    expect(view.publishSideChatSurface).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: nextSessionId, askQuestions: [],
    }));

    const nextQuestion = question(nextSessionId);
    ask(nextQuestion);
    expect(screen.getAllByTestId(TEST_IDS.questionOverlay)).toHaveLength(1);
    expect(view.publishSideChatSurface).toHaveBeenLastCalledWith(expect.objectContaining({
      askQuestions: [nextQuestion],
    }));
  });

  it.each(["new", "load"] as const)("does not reclaim ownership when a deferred %s response arrives after unmount", async (transition) => {
    const { api, emit, spies } = makeAskApi();
    const surface = approvalSurfaceStub();
    const onSessionIdChange = vi.fn();
    const view = renderSurface(api, surface, true, { openRequest: undefined, onSessionIdChange });
    await startTurn();
    emit({ type: "user_message", text: "hello", sessionId: "side-live", streamId: 1, sendRequestId: spies.send.mock.calls.at(-1)![3] });
    emit({ type: "done", streamId: 1 });
    expect(surface.claims.ownerOf("side-live")).toBe("side-chat:side-live");
    expect(onSessionIdChange).toHaveBeenCalledExactlyOnceWith("side-live");

    const response = deferred<{ ok: true; sessionId: string; messages: [] }>();
    if (transition === "new") {
      spies.new.mockReturnValueOnce(response.promise);
      await act(async () => { fireEvent.click(screen.getByTestId("side-chat-new")); });
      expect(spies.new).toHaveBeenCalledTimes(1);
    } else {
      (api.sideChat!.load as ReturnType<typeof vi.fn>).mockReturnValueOnce(response.promise);
      await view.update({ openRequest: { chatGroupId: "main", sessionId: "side-late", nonce: 1 } });
      expect(api.sideChat!.load).toHaveBeenCalledExactlyOnceWith("side-late");
    }
    view.unmount();
    expect(surface.claims.ownerOf("side-live")).toBeNull();
    const version = surface.claims.readVersion();

    await act(async () => {
      response.resolve({ ok: true, sessionId: "side-late", messages: [] });
      await response.promise;
    });
    expect(surface.claims.ownerOf("side-late")).toBeNull();
    expect(surface.claims.readVersion()).toBe(version);
    expect(onSessionIdChange).toHaveBeenCalledExactlyOnceWith("side-live");
    expect(view.publishSideChatSurface).toHaveBeenLastCalledWith(null);
  });

  it("draws a question its own session asked over its own composer, and tells the tile so", async () => {
    const { api, ask } = makeAskApi();
    const { publishSideChatSurface } = renderSurface(api);
    await waitFor(() => expect(publishSideChatSurface).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "side-9", shown: true }),
    ));

    ask(question("side-9"));
    const view = within(screen.getByTestId("side-chat-view"));
    expect(view.getByTestId(TEST_IDS.questionOverlay)).toBeTruthy();
    expect(view.getByTestId(TEST_IDS.questionOverlay).textContent).toContain("어느 형식으로 정리할까요?");
    const published = publishSideChatSurface.mock.calls.at(-1)![0] as { askQuestions: AskUserQuestionRequest[] };
    expect(published.askQuestions.map((each) => each.id)).toEqual(["ask-side-9"]);

    // A question for another session is somebody else's — a tile's, the window's — never drawn here.
    ask(question("elsewhere"));
    expect(view.getAllByTestId(TEST_IDS.questionOverlay)).toHaveLength(1);
  });

  it("keeps its claim and its cards while it is not shown — the card waits here for the user to come to it", async () => {
    const { api } = makeAskApi();
    const surface = approvalSurfaceStub();
    surface.queue = [approvalRequest({ id: "req-side", sessionId: "side-9" }) as unknown as ApprovalRequest];
    const { publishSideChatSurface, show } = renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));
    const view = () => within(screen.getByTestId("side-chat-view"));
    expect(view().getByTestId(TEST_IDS.approvalDock)).toBeTruthy();

    // Another tab took the panel: the panel's view is hidden, not unmounted.
    await show(false);
    expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9");
    expect(view().getByTestId(TEST_IDS.approvalDock)).toBeTruthy();
    expect(publishSideChatSurface).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "side-9", shown: false }),
    );

    await show(true);
    expect(publishSideChatSurface).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "side-9", shown: true }),
    );
  });

  it("reclaims and shows a parked approval after the panel is remounted", async () => {
    const { api } = makeAskApi();
    const surface = approvalSurfaceStub();
    const first = renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));

    first.unmount();
    expect(surface.claims.ownerOf("side-9")).toBeNull();
    surface.queue = [approvalRequest({ id: "parked-during-detach", sessionId: "side-9" }) as unknown as ApprovalRequest];
    const reattached = renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));
    expect(reattached.getByTestId(TEST_IDS.approvalDock).getAttribute("data-approval-request-id")).toBe("parked-during-detach");
  });

  it("leaves an extension-start consent for its session to the lane", async () => {
    const { api } = makeAskApi();
    const surface = approvalSurfaceStub();
    surface.queue = [approvalRequest({ id: "req-side-start", sessionId: "side-9", kind: "extension-start", toolName: "extension_start" }) as unknown as ApprovalRequest];
    renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));
    const view = within(screen.getByTestId("side-chat-view"));
    expect(view.queryByTestId(TEST_IDS.approvalDock)).toBeNull();
  });

  it("stacks its approval over its question — the approval stays the topmost decision", async () => {
    const { api, ask } = makeAskApi();
    const surface = approvalSurfaceStub();
    surface.queue = [approvalRequest({ id: "req-side-stack", sessionId: "side-9" }) as unknown as ApprovalRequest];
    renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));
    ask(question("side-9"));
    const view = within(screen.getByTestId("side-chat-view"));
    const dock = view.getByTestId(TEST_IDS.approvalDock);
    const overlay = view.getByTestId(TEST_IDS.questionOverlay);
    // Same z-index for both, so the later one in the document paints on top.
    expect(overlay.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps its question and its notices behind its approval until the answer, then hands the question the focus", async () => {
    const { api, ask, acceptTurn, emitFallback } = makeAskApi();
    const surface = approvalSurfaceStub();
    const { show } = renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));
    await startTurn();
    await acceptTurn(1, "side-9");
    surface.queue = [approvalRequest({ id: "req-side-over", sessionId: "side-9" }) as unknown as ApprovalRequest];
    show(true);
    ask(question("side-9"));
    const view = within(screen.getByTestId("side-chat-view"));
    const overlay = view.getByTestId(TEST_IDS.questionOverlay);
    await waitFor(() => expect(overlay.getAttribute("aria-hidden")).toBe("true"));
    expect(overlay.inert).toBe(true);
    expect(overlay.style.visibility).toBe("hidden");
    expect(view.getByTestId(TEST_IDS.approvalDock).contains(document.activeElement)).toBe(true);
    emitFallback({ from: "primary/model-a", to: "standby/model-b", streamId: 1 });
    expect(screen.queryByTestId("status-toast-message")).toBeNull();

    surface.queue = [];
    show(true);
    expect(overlay.inert).toBe(false);
    expect(overlay.hasAttribute("aria-hidden")).toBe(false);
    expect(overlay.style.visibility).toBe("");
    expect(screen.getByTestId("status-toast-message")).toHaveTextContent("standby/model-b");
    await waitFor(() => expect(overlay.querySelector('[role="option"]')).toBe(document.activeElement));
  });

  it("does not carry a provider notice held behind its approval into a new chat", async () => {
    const { api, acceptTurn, emit, emitFallback } = makeAskApi();
    const surface = approvalSurfaceStub();
    const { show } = renderSurface(api, surface);
    await waitFor(() => expect(surface.claims.ownerOf("side-9")).toBe("side-chat:side-9"));
    await startTurn();
    await acceptTurn(1, "side-9");
    surface.queue = [approvalRequest({ id: "req-side-new", sessionId: "side-9" }) as unknown as ApprovalRequest];
    show(true);
    emitFallback({ from: "primary/model-a", to: "standby/model-b", streamId: 1 });
    emit({ type: "done", streamId: 1 });
    expect(screen.getByTestId(TEST_IDS.approvalDock)).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByTestId("side-chat-new")); });

    expect(surface.claims.ownerOf("side-2")).toBe("side-chat:side-2");
    expect(screen.queryByTestId(TEST_IDS.approvalDock)).toBeNull();
    expect(screen.queryByTestId("status-toast-message")).toBeNull();
  });

  it("withdraws its surface from the tile only when it unmounts", async () => {
    const { api } = makeAskApi();
    const { publishSideChatSurface, unmount } = renderSurface(api);
    await waitFor(() => expect(publishSideChatSurface).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "side-9" }),
    ));
    // Before the loop had a session there was nothing to publish; from the moment it has one, the surface stays published
    // until the view goes.
    publishSideChatSurface.mockClear();
    unmount();
    expect(publishSideChatSurface).toHaveBeenCalledTimes(1);
    expect(publishSideChatSurface).toHaveBeenLastCalledWith(null);
  });
});

describe("SideChatView — the session its agents belong to (#2345)", () => {
  it("names its session to the panel on load and on a new chat, and leaves the agents to the panel", async () => {
    const { api, spies } = makeApi();
    (api.sideChat!.load as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, sessionId: "side-9", messages: [] });
    const onSessionIdChange = vi.fn();
    const view = renderView(api, { hasApiKey: true }, {
      openRequest: { chatGroupId: "main", sessionId: "side-9", nonce: 1 },
      onSessionIdChange,
    });
    await waitFor(() => expect(onSessionIdChange).toHaveBeenLastCalledWith("side-9"));

    fireEvent.click(screen.getByTestId("side-chat-new"));
    await waitFor(() => expect(spies.new).toHaveBeenCalled());
    await waitFor(() => expect(onSessionIdChange).toHaveBeenLastCalledWith("side-2"));

    // Unmounting (the side-chat tab closed) says nothing: the loop and the agents it started live on in main, and the panel
    // keeps listening for them.
    const calls = onSessionIdChange.mock.calls.length;
    view.unmount();
    expect(onSessionIdChange).toHaveBeenCalledTimes(calls);
  });
});

describe("SideChatView — attachment refusals are shown, not logged", () => {
  it("names a dropped file main refused, with the reason, in the side chat's own notice", async () => {
    const prepareFileDrop = vi.fn(async () => ({
      ok: false,
      error: "nothing-attachable",
      rejected: [{ name: "setup.exe", reason: "denied-extension" }],
    }));
    vi.stubGlobal("aveDrop", { prepareFileDrop, resolveDroppedPaths: () => [] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { api } = makeApi();
    const view = renderView(api);
    const file = new File(["MZ"], "setup.exe");
    fireEvent.drop(view.getByTestId(TEST_IDS.composer), { dataTransfer: { types: ["Files"], files: [file] } });
    await waitFor(() => {
      // The message element repeats its text while it scrolls, so the visible toast is matched by content.
      expect(view.getByTestId("status-toast").textContent).toContain(
        t("attachmentRejected.one", { name: "setup.exe", reason: t("attachmentRejected.reason.deniedExtension") }),
      );
    });
    expect(prepareFileDrop).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("SideChatView — Getting Started's first reply", () => {
  function renderPresented(api: AveApi) {
    const tree = (shown: boolean) => (
      <TooltipProvider>
        <ApprovalSurfaceProvider value={approvalSurfaceStub()}>
          <SideChatView api={api} shown={shown} />
        </ApprovalSurfaceProvider>
      </TooltipProvider>
    );
    const result = render(tree(true));
    return { present: (shown: boolean) => act(() => { result.rerender(tree(shown)); }) };
  }

  it("renders a Stop-hook revision in side chat and credits its first reply", async () => {
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      const { api, emit, spies } = makeApi();
      renderPresented(api);
      const hook = deferStopHookRevision();
      spies.send.mockImplementationOnce(async (_input, _attachments, _originSessionId, sendRequestId) => ({
        ok: true,
        result: await hook.run(emit, { streamId: 1, conversationId: "side-1", includeSessionId: true, includeAnswerSucceeded: true, sendRequestId }),
      }));
      try {
        await startTurn("Question");
        await act(async () => { await hook.entered; });
        expect(screen.getByText("Draft answer")).toBeInTheDocument();
        expect(credited).not.toHaveBeenCalled();
      } finally {
        await act(async () => { hook.release(); await spies.send.mock.results[0]?.value; });
      }
      expect(screen.getByText("Revised answer")).toBeVisible();
      const work = within(sideComposer().view.getByTestId("work-group"));
      fireEvent.click(work.getByRole("button", { expanded: false }));
      expect(work.getByText("Draft answer")).toBeVisible();
      expect(credited).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it.each([
    ["rail", "pending Stop hook", "full"],
    ["rail", "streaming revision", "full"],
    ["pane", "streaming revision", "full"],
    ["rail", "revision after reasoning", "tools"],
    ["rail", "revision after reasoning", "reasoning"],
    ["rail", "revision after reasoning", "full"],
    ["pane", "revision after reasoning", "tools"],
    ["pane", "revision after reasoning", "reasoning"],
    ["pane", "revision after reasoning", "full"],
  ] as const)("%s settles the transcript when Escape cancels a %s in %s", async (surface, stage, processingDisplayLevel) => {
    const { api, emit, spies, publishRunning } = makeApi();
    const boundSurface = surface === "pane"
      ? { kind: "terminal" as const, tabId: "terminal:fixture", name: "Shell", detail: null, detailTitle: null }
      : undefined;
    if (boundSurface) {
      const sideChat = api.sideChat;
      if (!sideChat) throw new Error("Missing side chat API");
      sideChat.paneHistory = vi.fn(async () => ({ ok: true as const, sessionId: null, messages: [] }));
    }
    renderView(api, { processingDisplayLevel }, { boundSurface });
    await act(async () => {});
    const revising = stage !== "pending Stop hook";
    const afterReasoning = stage === "revision after reasoning";
    const hook = deferStopHookRevision(revising ? "interrupted" : undefined, afterReasoning ? 1 : 0);
    const abort = new AbortController();
    spies.abort.mockImplementationOnce(async () => {
      abort.abort();
      publishRunning(false);
      return { ok: true };
    });
    spies.send.mockImplementationOnce(async (_input, _attachments, _originSessionId, sendRequestId) => {
      publishRunning(true);
      const result = await hook.run((frame) => {
        emit(frame);
        if (afterReasoning && frame.type === "assistant_round" && frame.roundIndex === 1) {
          emit({ type: "text_delta", streamId: 1, roundIndex: 1, text: "Late completed text" });
        }
      }, { streamId: 1, conversationId: "side-1", includeSessionId: true, includeAnswerSucceeded: true, sendRequestId }, abort.signal);
      return { ok: true, result };
    });
    try {
      await startTurn("Question");
      await act(async () => { await hook.entered; });
      expect(screen.getByText("Draft answer")).toBeVisible();
      if (revising) await act(async () => { hook.release(); await hook.revisionStarted; });
      fireEvent.keyDown(sideComposer().textarea, { key: "Escape" });
      await waitFor(() => expect(spies.abort).toHaveBeenCalledOnce());
      if (!revising) expect(screen.getByText("Draft answer")).toBeVisible();
    } finally {
      await act(async () => { hook.release(); hook.finishRevision(); await spies.send.mock.results[0]?.value; });
    }
    if (revising) {
      if (afterReasoning) expect(screen.getByText("Revised answer")).toBeVisible();
      for (const group of screen.queryAllByTestId("work-group")) {
        const toggle = within(group).queryByRole("button", { expanded: false });
        if (toggle) fireEvent.click(toggle);
      }
      expect(screen.getByText("Revised answer")).toBeVisible();
      expect(screen.getByTestId("assistant-interrupted-badge")).toBeVisible();
    } else {
      expect(screen.queryByTestId("assistant-interrupted-badge")).not.toBeInTheDocument();
    }
    if (processingDisplayLevel === "full") expect(screen.getByText("Draft answer")).toBeVisible();
    else expect(screen.queryByText("Draft answer")).toBeNull();
  });

  it("holds the credit while the side chat is not shown and gives it when the reply comes into view", async () => {
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      const { api, emit, acceptTurn } = makeApi();
      const { present } = renderPresented(api);
      await startTurn();
      await acceptTurn(1);
      present(false);
      emit({ type: "assistant_round", text: "Side answer", stopReason: "end_turn", hasToolCalls: false, streamId: 1, messageId: "side-answer" });
      emit({ type: "done", streamId: 1, answerSucceeded: { conversationId: "side-1", turnId: "local-stream/1", messageId: "side-answer" } });
      expect(credited).not.toHaveBeenCalled();

      present(true);
      expect(screen.getByTestId("side-chat-view").textContent).toContain("Side answer");
      expect(credited).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it("credits a succeeded answer once the side chat comes into view, even after a later turn failed while it was hidden", async () => {
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      const { api, emit, acceptTurn } = makeApi();
      const { present } = renderPresented(api);
      await startTurn();
      await acceptTurn(1);
      present(false);
      emit({ type: "assistant_round", text: "Side answer", stopReason: "end_turn", hasToolCalls: false, streamId: 1, messageId: "side-answer" });
      emit({ type: "done", streamId: 1, answerSucceeded: { conversationId: "side-1", turnId: "local-stream/1", messageId: "side-answer" } });
      // A follow-up goes out while the side chat is out of view, and its turn fails there.
      await startTurn("A follow-up");
      await acceptTurn(2);
      emit({ type: "text_delta", streamId: 2, text: "partial" });
      emit({ type: "error", streamId: 2, error: "boom" });
      expect(credited).not.toHaveBeenCalled();

      present(true);
      const transcript = screen.getByTestId("side-chat-view").textContent ?? "";
      expect(transcript).toContain("Side answer");
      expect(transcript).toContain("A follow-up");
      expect(credited).toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("gives no credit for a failed side-chat turn", async () => {
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      const { api, emit, acceptTurn } = makeApi();
      renderPresented(api);
      await startTurn();
      await acceptTurn(1);
      emit({ type: "text_delta", streamId: 1, text: "partial" });
      emit({ type: "error", streamId: 1, error: "boom" });
      expect(credited).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each([
    { label: "slash output", input: "/help", text: "Available commands", completion: { route: "command" } },
    { label: "a prompt-hook refusal", input: "Question", text: "Prompt blocked by policy", completion: {} },
    { label: "an interrupted reply", input: "Question", text: "Stopped answer", completion: { interrupted: true } },
    { label: "a reply with no text", input: "Question", text: "", completion: {} },
  ] as const)("gives no credit for $label in visible side chat", async ({ input, text, completion }) => {
    const { api, emit, acceptTurn } = makeApi();
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      renderPresented(api);
      await startTurn(input);
      await acceptTurn(1);
      if ("interrupted" in completion) {
        emit({ type: "assistant_round", text, stopReason: "end_turn", hasToolCalls: false, streamId: 1 });
      } else {
        emit({ type: "text_delta", streamId: 1, text });
      }
      emit({ type: "done", streamId: 1, ...completion });
      if (text) expect(screen.getByTestId("side-chat-view").textContent).toContain(text);
      expect(credited).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("gives no credit when a side-chat answer is followed by a failed guidance continuation", async () => {
    const { api, emit, acceptTurn } = makeApi();
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      renderPresented(api);
      await startTurn();
      await acceptTurn(1);
      emit({ type: "assistant_round", text: "Before guidance", stopReason: "end_turn", hasToolCalls: false, streamId: 1, continuesForGuidance: true });
      emit({ type: "guidance_injected", streamId: 1, text: "Revise this", roundBoundary: true, messageId: "guidance-row" });
      emit({ type: "error", streamId: 1, error: "Follow-up failed" });
      expect(screen.getByTestId("side-chat-view").textContent).toContain("Follow-up failed");
      expect(credited).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("draws recalled side-chat answers without awarding credit", async () => {
    const { api, spies } = makeApi();
    spies.load.mockResolvedValue({
      ok: true, sessionId: "past-side-chat",
      messages: [
        { index: 0, messageId: "past-question", role: "user", content: "Past question" },
        { index: 1, messageId: "past-answer", role: "assistant", content: "Past side-chat answer" },
      ],
    });
    const credited = vi.fn();
    const stop = onReplyShown(credited);
    try {
      renderView(api, undefined, { shown: true, chatGroupId: "main", openRequest: { chatGroupId: "main", sessionId: "past-side-chat", nonce: 1 } });
      expect(await screen.findByText("Past side-chat answer")).toBeVisible();
      expect(credited).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});
