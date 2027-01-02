import { TurnSignalTracker } from "../../src/ui/renderer/accessibility-signal-engine.js";
import "./setup.js";
import { act, fireEvent, render, renderHook, waitFor, within } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { legacyChatSink } from "../../src/__tests__/support/legacy-chat-sink.js";
import { deferStopHookRevision } from "../../src/__tests__/support/stop-hook-revision.js";
import { receivedKeyboardIntent, streamedKeyboardTurn } from "../../src/__tests__/support/user-keyboard-turn.js";
import { makeBasicConversationLoopDeps } from "../../src/engine/__tests__/support/conversation-loop-fixtures.js";
import { TooltipProvider } from "../../src/components/ui/tooltip.js";
import { createConversationActivityCoordinator } from "../../src/engine/conversation-activity-coordinator.js";
import type { PlatformConversationEvent } from "../../src/engine/conversation-platform-protocol.js";
import type { GenericMessage, StreamEvent } from "../../src/engine/llm/types.js";
import { ConversationLoop, type GuidanceQueueEntry, type TurnCallbacks, type TurnResult } from "../../src/engine/conversation-loop.js";
import { t } from "../../src/i18n/runtime.js";
import { handleChatSend } from "../../src/ipc/handlers/chat.js";
import type { IpcDeps } from "../../src/ipc/types.js";
import { ConversationInputBinding, createConversationInputSteerer } from "../../src/ipc/handlers/conversation-input.js";
import { deferTurnCompletion, runStreamedTurn } from "../../src/ipc/handlers/chat-stream.js";
import type { ChatEntry, ChatStreamEvent } from "../../src/lib/chat-stream-state.js";
import { serializeHistoryMessage } from "../../src/shared/chat-history.js";
import type { ConversationInputCommand, ConversationInputReply, ConversationInputState } from "../../src/shared/conversation-input-command.js";
import { formatQueueInject } from "../../src/shared/conversation-input-grouping.js";
import type { ComposerHandle } from "../../src/ui/renderer/components/Composer.js";
import { MessageQueuePanel } from "../../src/ui/renderer/components/MessageQueuePanel.js";
import { TranscriptWithView as TranscriptRenderer } from "../../src/__tests__/support/transcript-renderer.js";
import { useChatState } from "../../src/ui/renderer/hooks/use-chat-state.js";
import { useConversationInput } from "../../src/ui/renderer/hooks/use-conversation-input.js";
import { discardDeletedSessionDrafts, getRefusedDrafts } from "../../src/ui/renderer/state/refused-conversation-drafts.js";
import { useSendMessage, type HandleAskRefFn } from "../../src/ui/renderer/hooks/use-send-message.js";
import { useSideChat } from "../../src/ui/renderer/hooks/use-side-chat.js";
import type { AveApi } from "../../src/ui/renderer/types.js";
import { historyToEntries } from "../../src/ui/renderer/utils/history.js";
import { indexTurnSummaries } from "../../src/ui/renderer/utils/index-turn-summaries.js";
import { selectSubscriptionRuntimeUiPolicy } from "../../src/ui/renderer/utils/subscription-runtime-ui-policy.js";
import { deferred } from "./helpers.js";
import { makeMockAveApi } from "./mock-ave-api.js";

/** Outgoing redaction off. */
const settingsService = { get: () => undefined } as never;

enum TerminalPath {
  Completed = "completed",
  ReportedFailure = "reportedFailure",
  NonAnswerReturn = "nonAnswerReturn",
  QueueInterrupt = "queueInterrupt",
  PlainStop = "plainStop",
  PreAdmissionRefusal = "preAdmissionRefusal",
  PreEntryCancel = "preEntryCancel",
  OwnedInvokeFailure = "ownedInvokeFailure",
  HostExecutionThrow = "hostExecutionThrow",
  Superseded = "superseded",
  OwnerRevoked = "ownerRevoked",
}

interface Scenario {
  name: string;
  control?: true;
  firstSuffix?: string;
  checkpoint?: true;
  toolFirst?: true;
  second?: "answer" | "empty" | "reasoning" | "tool";
  guide?: true;
  partial?: true;
  notice?: "context-error" | "stream-error" | "cap";
  result?: TurnResult["stopReason"];
  command?: true;
  reject?: true;
  afterRun?: true;
  refuse?: true;
  queuedThrow?: true;
  queuedSteers?: true;
  hostSuccessor?: "interrupt" | "drain";
}

const SCENARIOS = {
  [TerminalPath.Completed]: [
    { name: "usable continuation", guide: true, second: "answer" },
    { name: "empty continuation", guide: true, second: "empty" },
    { name: "empty after held suffix", guide: true, second: "empty", firstSuffix: "<s" },
    { name: "next answer after a checkpoint", guide: true, second: "answer", checkpoint: true },
    { name: "reasoning nudges end without an answer", guide: true, second: "reasoning" },
    { name: "tool work before two delivered rows", guide: true, second: "answer", toolFirst: true },
    { name: "ordinary completion", control: true, second: "answer" },
  ],
  [TerminalPath.ReportedFailure]: [
    { name: "context error and done", notice: "context-error", result: "context-error" },
    { name: "provider error and done", guide: true, notice: "stream-error", result: "stream-error" },
    { name: "cap diagnostic", notice: "cap", result: "round-cap" },
    { name: "failure without an error frame", result: "stream-error" },
  ],
  [TerminalPath.NonAnswerReturn]: [
    { name: "input wait", guide: true, second: "tool", result: "input-required" },
    { name: "round cap", guide: true, result: "round-cap" },
    { name: "output cap", result: "max_tokens" },
    { name: "blocked start", control: true, partial: true, result: "blocked" },
    { name: "delta-only command", control: true, command: true, partial: true },
  ],
  [TerminalPath.QueueInterrupt]: [
    { name: "textless model abort and dropped steer", result: "interrupted" },
    { name: "partial model abort and dropped steer", result: "interrupted", partial: true },
    { name: "abort after a delivered tool round", result: "interrupted", guide: true, second: "tool" },
  ],
  [TerminalPath.PlainStop]: [
    { name: "textless Stop with late done", guide: true },
    { name: "partial Stop with late done", guide: true, partial: true },
    { name: "ordinary partial Stop retains Retry", control: true, partial: true },
    { name: "abort invoke refusal", refuse: true },
    { name: "abort invoke rejection", reject: true },
    { name: "two steers remain visible and resume after a stopped handoff", queuedSteers: true },
  ],
  [TerminalPath.PreAdmissionRefusal]: [
    { name: "interrupt refused before entry", refuse: true, partial: true },
  ],
  [TerminalPath.PreEntryCancel]: [
    { name: "send or replay synthetic done", control: true },
  ],
  [TerminalPath.OwnedInvokeFailure]: [
    { name: "rejection without a terminal", reject: true },
    { name: "rejection after delivered guidance", guide: true, reject: true },
    { name: "refusal after delivered guidance", guide: true, refuse: true },
  ],
  [TerminalPath.HostExecutionThrow]: [
    { name: "runner throws", reject: true, partial: true },
    { name: "admitted after-turn successor throws without a renderer invoke", queuedThrow: true },
    { name: "post-turn throw outside the runner", reject: true, afterRun: true, guide: true, second: "answer" },
  ],
  [TerminalPath.Superseded]: [
    { name: "successor prelude before old done or error", guide: true, partial: true },
    { name: "late rejection after the successor prelude", guide: true, partial: true, reject: true },
    { name: "old invoke rejects during a host Send Now successor", reject: true, hostSuccessor: "interrupt" },
    { name: "old invoke rejects during an automatically drained successor", reject: true, hostSuccessor: "drain" },
  ],
  [TerminalPath.OwnerRevoked]: [
    { name: "replaced transcript ignores revoked stream and dropped guidance", result: "interrupted" },
  ],
} satisfies Record<TerminalPath, readonly Scenario[]>;

const SURFACES = ["main", "rail", "pane"] as const;
const LEVELS = ["full", "reasoning", "tools"] as const;
const SESSION_ID = "transcript-session";
const FIRST = "First complete answer";
const NEXT = "Next complete answer";
const STEER = "Use a shorter format";
const PARTIAL = "Unfinished draft";
const NEXT_PROMPT = "Successor prompt";
const LATE = "Late frame must not render";
const SUMMARY = { turnDurationMs: 25, toolCount: 0, cumulativeToolMs: 0, tokensIn: 12, freshInputTokens: 12, tokensOut: 7, endedByEndTurn: true } as const;

afterEach(() => discardDeletedSessionDrafts(SESSION_ID));

function mountSurface(surface: typeof SURFACES[number]) {
  const { api: base, emitChatStream } = makeMockAveApi();
  let sideListener: ((frame: ChatStreamEvent) => void) | undefined;
  const send = vi.fn<NonNullable<AveApi["sideChat"]>["send"]>();
  const abort = vi.fn<NonNullable<AveApi["sideChat"]>["abort"]>(async () => ({ ok: true }));
  const api = Object.assign(base, {
    chatAbort: abort,
    sideChat: {
      send,
      abort,
      onStream: (listener: (frame: ChatStreamEvent) => void) => {
        sideListener = listener;
        return () => { sideListener = undefined; };
      },
      onFallback: () => () => {},
      new: async () => ({ ok: true, sessionId: "replacement" }),
    },
  }) as unknown as AveApi;
  const isMain = surface === "main";
  let draft = "";
  const setQuestion = (next: string | ((current: string) => string)) => {
    draft = typeof next === "string" ? next : next(draft);
  };
  const main = renderHook(() => {
    const state = useChatState(api, () => {});
    const handleAskRef = useRef<HandleAskRefFn>(async () => {});
    const { handleAsk } = useSendMessage({
      ...state, api, t, handleAskRef,
      currentSessionId: SESSION_ID, currentSessionIdRef: { current: SESSION_ID },
      canSend: () => true, checkApiKey: async () => true,
      composeOutgoing: (text) => ({ text, attachments: [] }),
      sessionLoad: vi.fn(), refreshSessions: vi.fn(), attachments: [], setAttachments: vi.fn(),
      llmVendor: "openai", llmModel: "test-model",
      llmReadyWithoutApiKey: true, activeChatModel: { kind: "api", vendor: "openai", model: "test-model" },
      subscriptionRuntimePolicy: selectSubscriptionRuntimeUiPolicy({
        activeSubscriptionRuntime: null, settingsLoaded: true, capabilities: null,
      }),
      onOpenSettings: vi.fn(), setQuestion,
    });
    return { ...state, handleAsk };
  }).result;
  const side = renderHook(() => useSideChat(api, surface === "pane" ? { paneTabId: "side-chat:steer-test" } : {})).result;
  const wire: ChatStreamEvent[] = [];
  const emit = (frame: ChatStreamEvent) => {
    wire.push(frame);
    if (isMain) emitChatStream(frame);
    else sideListener?.(frame);
  };
  const requestId = () => isMain
    ? (base.chatSend.mock.calls.at(-1)?.[5] as Parameters<AveApi["chatSend"]>[5])?.sendRequestId
    : send.mock.calls.at(-1)?.[3];
  const sink = (streamId: number, sendRequestId = requestId()) => legacyChatSink(
    (_channel, payload) => emit(payload as ChatStreamEvent), { streamId, conversationId: SESSION_ID, includeSessionId: true, sendRequestId },
  );
  return {
    wire, emit, sink, abort, setQuestion, draft: () => draft,
    sendRequestId: requestId,
    armInterrupt: () => { if (isMain) main.current.markLastAssistantInterrupted(); },
    entries: () => isMain ? main.current.entries : side.current.entries,
    streaming: () => isMain ? main.current.streaming : side.current.isStreaming,
    send: (text: string, invoke: () => Promise<{ ok: true; result: unknown } | { ok: false; error: string }>, queue = false) => {
      if (isMain) {
        base.chatSend.mockImplementationOnce(invoke);
        const submitted = draft;
        return main.current.handleAsk(text, "default", undefined, { canReplaceDraft: () => draft === submitted || !draft });
      }
      send.mockImplementationOnce(invoke);
      return side.current.send(text, queue ? { inputOrigin: "queue-auto" } : undefined);
    },
    stop: () => isMain ? api.chatAbort().catch(() => undefined) : side.current.abort(),
    replace: () => isMain ? main.current.clearForNewChat() : side.current.newSession(),
  };
}

function round(callbacks: TurnCallbacks, text: string, messageId: string, options: Partial<Parameters<NonNullable<TurnCallbacks["onAssistantRound"]>>[0]> = {}) {
  callbacks.onAssistantRound?.({ roundIndex: 0, text, thought: "", messageId, stopReason: "end_turn", hasToolCalls: false, ...options });
}

function deliver(callbacks: TurnCallbacks, text = STEER, messageId = "steer-row") {
  callbacks.onGuidanceInjected?.(text, { messageId, steering: true, roundBoundary: true });
}

function transcript(entries: ChatEntry[], streaming: boolean, isMain: boolean, levels: readonly typeof LEVELS[number][] = LEVELS) {
  return <TooltipProvider>{levels.map(level => <TranscriptRenderer
    key={level}
    entries={entries}
    streaming={streaming}
    currentSessionId={SESSION_ID}
    processingDisplayLevel={level}
    turnSummaryByTurnStart={indexTurnSummaries(entries)}
    actions={isMain ? { onRetryEffort: vi.fn() } : undefined}
  />)}</TooltipProvider>;
}

function expectRevisionError(view: ReturnType<typeof mountSurface>, isMain: boolean, message: string) {
  for (const level of LEVELS) {
    const rendered = render(transcript(view.entries(), view.streaming(), isMain, [level]));
    try {
      const partial = rendered.getByText("Revised answer");
      const error = rendered.getByText(message);
      expect(partial, level).toBeVisible();
      expect(error, level).toBeVisible();
      expect(partial.compareDocumentPosition(error), level).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    } finally {
      rendered.unmount();
    }
  }
}

function QueueSurface({ command, subscribe }: {
  command: (value: ConversationInputCommand) => Promise<ConversationInputReply>;
  subscribe: (listener: (state: ConversationInputState) => void) => () => void;
}) {
  const composerRef = useRef<ComposerHandle>(null);
  const { store, paused, resume } = useConversationInput({
    command, subscribe, composerRef, currentSessionId: SESSION_ID, question: "", attachments: [],
    onAsk: () => {}, onAbort: () => {}, setQuestion: () => {}, setAttachments: () => {},
  });
  return <TooltipProvider><MessageQueuePanel store={store} paused={paused} onResume={resume}
    onSendNow={() => {}} heldByApproval={false} /></TooltipProvider>;
}

async function expectStoppedSteersToResume(view: ReturnType<typeof mountSurface>) {
  const activity = createConversationActivityCoordinator();
  const heldTurn = deferred<void>();
  const entered = deferred<void>();
  const secondSteer = "Include examples";
  const steers = [STEER, secondSteer];
  const resumed = vi.fn(async (input: string, callbacks: TurnCallbacks): Promise<TurnResult> => {
    callbacks.onInputAdmitted?.();
    round(callbacks, NEXT, "resumed-row");
    return { text: input, toolCalls: [], route: "chat", stopReason: "end_turn" };
  });
  const initialLoop = Object.assign(Object.create(ConversationLoop.prototype) as ConversationLoop, {
    guidanceQueue: [] as GuidanceQueueEntry[],
    getSessionId: () => SESSION_ID,
    hasActiveTurn: () => activity.activeTurn() !== null,
    queueGuidanceWithDisposition(text: string, disposition: Omit<GuidanceQueueEntry, "text">) {
      initialLoop.guidanceQueue.push({ text, ...disposition });
      return "queued" as const;
    },
    async runTurn(_input: string, callbacks: TurnCallbacks): Promise<TurnResult> {
      round(callbacks, FIRST, "first-row", { continuesForGuidance: true });
      entered.resolve();
      await heldTurn.promise;
      await initialLoop.dropPendingGuidance("turn-ended", callbacks);
      return { text: FIRST, toolCalls: [], route: "chat", stopReason: "interrupted" };
    },
  });
  const listeners = new Set<(state: ConversationInputState) => void>();
  const binding = new ConversationInputBinding(() => 1, {
    getSessionId: () => SESSION_ID,
    isCurrent: () => true, isReady: () => true, isHeld: () => false,
    isBusy: activity.isBusy, isTurnRunning: () => activity.activeTurn() !== null,
    steer: createConversationInputSteerer(initialLoop, activity.activeTurn, input => input, () => binding.reconcile()),
    publish: state => { for (const listener of listeners) listener(state); },
    send: (claim, admission) => {
      void activity.trackTurn(() => {
        const completion = deferTurnCompletion(view.sink(11, claim.requestId));
        completion.publishAfterTurnSettles(activity.onTurnSettled);
        return runStreamedTurn({ runTurn: resumed } as unknown as ConversationLoop, formatQueueInject(claim.rows), event => {
          if (event.kind === "turn.started") admission.enter();
          completion.sink(event);
        }, { settingsService, inputOrigin: "queue-auto", queueDelivery: admission.delivery, displayText: admission.displayText, hostSubmitted: true });
      });
      return true;
    },
  });
  binding.observe(activity.onAdmissionOpen(binding.reconcile), activity.onTurnOutcome(result => binding.observeOutcome(result)));
  const command = async (value: ConversationInputCommand) => binding.command(value, false);
  const subscribe = (listener: (state: ConversationInputState) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const panel = render(<QueueSurface command={command} subscribe={subscribe} />);
  let pending!: Promise<void>;
  view.abort.mockImplementation(async () => {
    heldTurn.resolve();
    await activity.activeTurn();
    return { ok: true };
  });
  await act(async () => {
    pending = view.send("Start", async () => {
      const completion = deferTurnCompletion(view.sink(10));
      const result = await activity.trackTurn((abortSignal) => {
        completion.publishAfterTurnSettles(activity.onTurnSettled);
        return runStreamedTurn(initialLoop, "Start", completion.sink, { settingsService, inputOrigin: "user-keyboard", abortSignal });
      });
      return { ok: true, result };
    });
    await entered.promise;
    for (const text of steers) binding.command({ kind: "add", mode: "steer", generation: binding.current().generation, text }, false);
  });
  expect(panel.getAllByTestId("message-queue-row-handed-off")).toHaveLength(1);
  await act(async () => { await view.stop(); await pending; });
  expect(view.abort).toHaveBeenCalledOnce();
  expect(panel.getAllByTestId("message-queue-row-text").map(row => row.textContent)).toEqual(steers);
  expect(panel.queryByTestId("message-queue-row-paused")).toBeNull();
  expect(panel.getByTestId("message-queue-paused-notice")).toBeVisible();
  expect(view.wire.some(frame => frame.type === "guidance_dropped")).toBe(false);
  expect(view.entries().some(entry => entry.kind === "system" && entry.text.includes(STEER))).toBe(false);
  expect(view.entries()).toContainEqual(expect.objectContaining({ messageId: "first-row", text: FIRST }));
  expect(resumed).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(panel.getByTestId("message-queue-resume"));
    await activity.activeTurn();
  });
  expect(resumed).toHaveBeenCalledOnce();
  expect(resumed.mock.calls[0]?.[0]).toBe(t("be_conversationInput.queueInjectHeader") + steers.map(text => `- ${text}`).join("\n"));
  const delivered = view.entries().filter(entry => entry.kind === "user" && entry.injectHint === "queue");
  expect(delivered).toEqual([expect.objectContaining({ text: steers.join("\n\n") })]);
  expect(view.entries()).toContainEqual(expect.objectContaining({ messageId: "resumed-row", text: NEXT }));
  expect(panel.queryByTestId("message-queue-panel")).toBeNull();
  const rendered = render(transcript(view.entries(), false, false));
  const batches = rendered.getAllByTestId("user-message-bubble").filter(bubble => bubble.textContent?.includes(steers[0]));
  expect(batches).toHaveLength(LEVELS.length);
  for (const bubble of batches) {
    expect(within(bubble).getAllByTestId("user-message-delivery-badge")).toHaveLength(1);
    expect(within(bubble).getByTestId("user-message-delivery-badge")).toHaveTextContent(t("chatView.sentAfterResponse"));
    expect(bubble.textContent).toContain(steers.join("\n\n"));
    expect(bubble.textContent).not.toContain(t("be_conversationInput.queueInjectHeader").trim());
  }
}

const cases = Object.values(TerminalPath).flatMap(path =>
  (SCENARIOS[path] as readonly Scenario[]).map(scenario => ({ path, scenario, name: scenario.name })));

describe.each(SURFACES)("committed answers on %s in all processing displays", (surface) => {
  it.each([
    { name: "provider error after reasoning", outcome: "error", reasoningRounds: 1, replayRound: undefined },
    { name: "a late delta from the completed reasoning round", outcome: "success", reasoningRounds: 1, replayRound: 1 },
    { name: "consecutive reasoning rounds with a late delta", outcome: "success", reasoningRounds: 2, replayRound: 2 },
  ] as const)("keeps round boundaries through $name", async ({ outcome, reasoningRounds, replayRound }) => {
    const view = mountSurface(surface);
    const hook = deferStopHookRevision(outcome, reasoningRounds);
    let running: ReturnType<typeof view.send> | undefined;
    try {
      await act(async () => {
        running = view.send("Question", async () => ({
          ok: true,
          result: await hook.run((frame) => {
            view.emit(frame);
            if (replayRound !== undefined && frame.type === "assistant_round" && frame.roundIndex === replayRound) {
              view.emit({ type: "text_delta", streamId: frame.streamId, roundIndex: replayRound, text: "Late completed text" });
            }
          }, {
            streamId: 10, conversationId: SESSION_ID, includeSessionId: true, includeAnswerSucceeded: true, sendRequestId: view.sendRequestId(),
          }),
        }));
        await hook.entered;
      });
      await act(async () => { hook.release(); await hook.revisionStarted; });
      await waitFor(() => expect(view.entries()).toContainEqual(expect.objectContaining({
        kind: "assistant", text: "Revised answer", streaming: true,
      })));
    } finally {
      await act(async () => { hook.release(); hook.finishRevision(); await running; });
    }
    const reasoning = view.entries().filter((entry) => entry.kind === "reasoning");
    expect(reasoning.map((entry) => entry.text)).toEqual([
      ...Array.from({ length: reasoningRounds }, (_, index) => `Revision thought ${index + 1}`),
      "Revision reasoning",
    ]);
    expect(reasoning.every((entry) => !entry.streaming)).toBe(true);
    const answers = view.entries().filter((entry) => entry.kind === "assistant").filter((entry) => entry.text);
    expect(answers[0]).toMatchObject({ text: "Draft answer", phase: "work" });
    expect(answers[0]?.interrupted).toBeFalsy();
    expect(answers[1]).toMatchObject({
      text: outcome === "success" ? "Revised answer finished" : "Revised answer",
      streaming: false,
    });
    if (outcome === "error") {
      const message = view.wire.find((frame) => frame.type === "error")?.error;
      if (!message) throw new Error("Expected a provider error frame");
      expect(answers).toHaveLength(3);
      expect(answers[2]).toMatchObject({ terminalError: true, text: message });
      expectRevisionError(view, surface === "main", message);
    } else {
      expect(answers).toHaveLength(2);
    }
    expect(answers[1]?.interrupted).toBeFalsy();
    const receipts = view.wire.flatMap((frame) => frame.answerSucceeded ? [frame.answerSucceeded] : []);
    expect(receipts).toHaveLength(outcome === "success" ? 1 : 0);
    if (outcome === "success") expect(answers[1]?.messageId).toBe(receipts[0]?.messageId);
  });

  it.each(["success", "interrupted", "error"] as const)("keeps a streaming Stop-hook revision on %s", async (outcome) => {
    const view = mountSurface(surface);
    const hook = deferStopHookRevision(outcome);
    const abort = new AbortController();
    view.abort.mockImplementationOnce(async () => {
      abort.abort();
      return { ok: true };
    });
    let running: ReturnType<typeof view.send> | undefined;
    try {
      await act(async () => {
        running = view.send("Question", async () => ({
          ok: true,
          result: await hook.run(view.emit, {
            streamId: 10, conversationId: SESSION_ID, includeSessionId: true, includeAnswerSucceeded: true, sendRequestId: view.sendRequestId(),
          }, abort.signal),
        }));
        await hook.entered;
      });
      await act(async () => { hook.release(); await hook.revisionStarted; });
      if (outcome === "success") {
        await waitFor(() => expect(view.entries()).toContainEqual(expect.objectContaining({
          kind: "assistant", text: "Revised answer", streaming: true,
        })));
        expect(view.entries()).toContainEqual(expect.objectContaining({
          kind: "reasoning", text: "Revision reasoning", streaming: true,
        }));
        const beforeStaleFrames = view.entries();
        await act(async () => {
          view.emit({ type: "text_delta", streamId: 10, roundIndex: 0, text: "Late draft text" });
          view.emit({ type: "reasoning_delta", streamId: 11, roundIndex: 2, text: "Foreign reasoning" });
        });
        expect(view.entries()).toEqual(beforeStaleFrames);
        const rendered = render(transcript(view.entries(), true, surface === "main"));
        expect(within(rendered.container).getAllByText("Revised answer").length).toBeGreaterThan(0);
        expect(view.wire.some((frame) => frame.type === "done")).toBe(false);
      }
      if (outcome === "interrupted") {
        await act(async () => { view.armInterrupt(); await view.stop(); });
        expect(abort.signal.aborted).toBe(true);
      }
    } finally {
      await act(async () => { hook.release(); hook.finishRevision(); await running; });
    }
    const answers = (entries: ChatEntry[]) => entries.flatMap((entry) =>
      entry.kind === "assistant" && entry.text ? [{ text: entry.text, interrupted: entry.interrupted === true }] : []);
    const receipts = view.wire.flatMap((frame) => frame.answerSucceeded ? [frame.answerSucceeded] : []);
    if (outcome === "interrupted") {
      const saved = historyToEntries(hook.loop.history.getMessages().map(serializeHistoryMessage));
      expect(answers(saved)).toEqual([
        { text: "Draft answer", interrupted: false },
        { text: "Revised answer", interrupted: true },
      ]);
      expect(answers(view.entries())).toEqual(answers(saved));
    } else if (outcome === "error") {
      const error = view.wire.find((frame) => frame.type === "error")?.error;
      if (!error) throw new Error("Expected a provider error frame");
      expect(answers(view.entries()).map(({ text }) => text)).toEqual(["Draft answer", "Revised answer", error]);
      expectRevisionError(view, surface === "main", error);
    } else {
      expect(receipts).toHaveLength(1);
      expect(view.entries()).toContainEqual(expect.objectContaining({
        text: "Revised answer finished", phase: "final", messageId: receipts[0]?.messageId,
      }));
      return;
    }
    expect(receipts).toEqual([]);
  });

  it("keeps the steer above the answer it shaped when Stop adds context", async () => {
    const view = mountSurface(surface);
    const entered = deferred<void>();
    const release = deferred<void>();
    const allow = { decision: "allow", results: [] };
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      disableSessionPersistence: true,
      scriptHookManager: {
        setTrustedHooks() {},
        setTrustedRegistry() {},
        size: () => 0,
        runUserPromptSubmit: async () => allow,
        async runLifecycleEvent(event: string) {
          if (event !== "Stop") return allow;
          entered.resolve();
          await release.promise;
          return {
            decision: "allow",
            results: [{
              additionalContext: "Hook context", hookType: "Stop", hookPath: "/hooks/stop",
              commandIdentity: "stop", decision: "allow",
            }],
          };
        },
      },
    }));
    let roundCount = 0;
    loop.provider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        const first = ++roundCount === 1;
        if (first) loop.queueGuidance(STEER);
        yield { type: "text_delta", text: first ? FIRST : NEXT };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    let running: ReturnType<typeof view.send> | undefined;
    try {
      await act(async () => {
        running = view.send("Start", async () => ({
          ok: true,
          result: await runStreamedTurn(loop, "Start", view.sink(10), streamedKeyboardTurn(loop)),
        }));
        await entered.promise;
      });
    } finally {
      await act(async () => { release.resolve(); await running; });
    }
    const transcriptRows = view.entries().flatMap((entry) => entry.kind === "assistant" || entry.kind === "user"
      ? [entry.text.includes("Hook context") ? "Hook context" : entry.text]
      : []);
    expect(transcriptRows).toEqual(["Start", FIRST, STEER, NEXT, "Hook context"]);
  });

  it.each([
    ["step-limit", "응답 단계 한도", "round-cap"],
    ["joined-limit", "합산 글자 수 한도", "end_turn"],
    ["turn-ended", "응답 종료", "end_turn"],
  ] as const)("shows the localized %s notice for an unapplied steer", async (reason, label, stopReason) => {
    const view = mountSurface(surface);
    await act(async () => {
      await view.send("Start", async () => {
        const loop = { async runTurn(_input: string, callbacks: TurnCallbacks): Promise<TurnResult> {
          if (reason === "step-limit") callbacks.onError?.("Response step limit reached");
          callbacks.onGuidanceDropped?.(STEER, reason);
          return { text: "", toolCalls: [], route: "chat", stopReason };
        } } as unknown as ConversationLoop;
        const result = await runStreamedTurn(loop, "Start", view.sink(10), { settingsService, inputOrigin: "user-keyboard" });
        return { ok: true, result };
      });
    });
    expect(view.entries()).toContainEqual({
      kind: "system",
      text: `전달되지 않음 · ${label}: ${STEER}`,
    });
  });

  it.each(["guidance_injected", "assistant_round"] as const)("ignores replayed %s during a newer draft on the same stream", async type => {
    const view = mountSurface(surface);
    const finish = deferred<{ ok: true; result: unknown }>();
    let pending!: Promise<void>;
    let running!: Promise<TurnResult>;
    await act(async () => {
      pending = view.send("Start", () => {
        const sink = view.sink(10);
        const loop = { async runTurn(_input: string, callbacks: TurnCallbacks): Promise<TurnResult> {
          round(callbacks, FIRST, "first-row", { continuesForGuidance: true });
          callbacks.onTextDelta?.(NEXT);
          deliver(callbacks);
          round(callbacks, NEXT, "second-row", { roundIndex: 1, continuesForGuidance: true });
          await finish.promise;
          return { text: "", toolCalls: [], route: "chat", stopReason: "end_turn" };
        } } as unknown as ConversationLoop;
        running = runStreamedTurn(loop, "Start", sink, { settingsService, inputOrigin: "user-keyboard" });
        return finish.promise;
      });
    });
    const replay = view.wire.findLast(frame => frame.type === type);
    if (!replay) throw new Error("Missing boundary frame");
    await act(async () => {
      view.emit({ type: "reasoning_delta", streamId: 10, text: "New thought" });
      view.emit({ type: "text_delta", streamId: 10, text: PARTIAL });
    });
    await waitFor(() => expect(view.entries().find(row => row.kind === "assistant" && row.text === PARTIAL))
      .toMatchObject({ streaming: true }));
    const beforeReplay = view.entries();
    await act(async () => view.emit({ ...replay }));
    expect(view.entries()).toBe(beforeReplay);
    await act(async () => view.emit({ type: "text_delta", streamId: 10, text: " continues" }));
    await waitFor(() => expect(view.entries().find(row => row.kind === "assistant" && row.text === `${PARTIAL} continues`))
      .toMatchObject({ streaming: true }));
    await act(async () => {
      finish.resolve({ ok: true, result: {} });
      await Promise.all([pending, running]);
    });
  });

  it.each(cases.filter(({ path, scenario }) => surface === "main"
    || (path !== TerminalPath.PreEntryCancel && !(path === TerminalPath.PlainStop && scenario.control))))("$path: $name", async ({ path, scenario }) => {
    const view = mountSurface(surface);
    const isMain = surface === "main";
    if (scenario.queuedSteers) {
      await expectStoppedSteersToResume(view);
      return;
    }
    if (scenario.queuedThrow) {
      const activity = createConversationActivityCoordinator();
      const previous = deferred<void>();
      const throwing = deferred<void>();
      const entered = deferred<void>();
      let nextStreamId = 10;
      const runTurn = async (input: string, callbacks: TurnCallbacks): Promise<TurnResult> => {
        callbacks.onInputAdmitted?.();
        if (input === "After failure") {
          round(callbacks, NEXT, "after-failure-row");
          return { text: NEXT, toolCalls: [], route: "chat", stopReason: "end_turn" };
        }
        callbacks.onTextDelta?.(PARTIAL);
        entered.resolve();
        await throwing.promise;
        throw new Error("Execution failed");
      };
      const deps = {
        conversationLoop: { getSessionId: () => SESSION_ID, getSessionKind: () => "side-chat", runTurn },
        settingsService: { get: () => ({ piiRedactEnabled: false }) },
      } as unknown as IpcDeps;
      const queue = new ConversationInputBinding(() => 1, {
        getSessionId: () => SESSION_ID,
        isCurrent: () => true, isReady: () => true, isHeld: () => false,
        isBusy: activity.isBusy, isTurnRunning: () => activity.activeTurn() !== null, publish: () => {},
        send: (claim, queueAdmission, finish) => {
          void handleChatSend(deps, {
            input: claim.rows.map(row => row.text).join("\n"), inputOrigin: "queue-auto", sendRequestId: claim.requestId,
          }, {
            allocateStreamId: () => ++nextStreamId, createStreamEventSink: streamId => view.sink(streamId, claim.requestId),
            trackStreamTurn: activity.trackTurn, onTurnSettled: activity.onTurnSettled, queueAdmission,
          }).then(finish, finish);
          return true;
        },
      });
      queue.observe(activity.onAdmissionOpen(queue.reconcile), activity.onTurnOutcome(result => queue.observeOutcome(result)));
      let initialSend!: Promise<void>;
      await act(async () => {
        initialSend = view.send("Start", async () => {
          const sink = view.sink(10);
          return { ok: true, result: await activity.trackTurn(async () => {
            const completion = deferTurnCompletion(sink);
            completion.publishAfterTurnSettles(activity.onTurnSettled);
            const loop = { async runTurn(_input: string, callbacks: TurnCallbacks): Promise<TurnResult> {
              round(callbacks, FIRST, "first-row");
              await previous.promise;
              return { text: FIRST, toolCalls: [], route: "chat", stopReason: "end_turn" };
            } } as unknown as ConversationLoop;
            return runStreamedTurn(loop, "Start", completion.sink, { settingsService, inputOrigin: "user-keyboard" });
          }) };
        });
      });
      const added = queue.command({ kind: "add", mode: "queue", generation: queue.current().generation, text: NEXT_PROMPT }, false);
      expect(added).toMatchObject({ ok: true, running: true, snapshot: { rows: [{ text: NEXT_PROMPT }] } });
      await act(async () => { previous.resolve(); await initialSend; await entered.promise; });
      await waitFor(() => expect(view.entries().find(row => row.kind === "assistant" && row.text === PARTIAL))
        .toMatchObject({ streaming: true }));
      expect(queue.publish()).toMatchObject({ running: true, snapshot: { rows: [] } });
      await act(async () => { throwing.resolve(); await activity.activeTurn()?.catch(() => {}); });
      expect(queue.publish()).toMatchObject({ running: false, snapshot: { paused: true, rows: [] } });
      expect(view.streaming()).toBe(false);
      expect(view.entries().some(row => "streaming" in row && row.streaming)).toBe(false);
      expect(view.entries()).toContainEqual(expect.objectContaining({ messageId: "first-row", text: FIRST }));
      expect(view.entries()).toContainEqual(expect.objectContaining({ terminalError: true, text: t("useChatState.unknownError") }));
      expect(view.wire.filter(frame => frame.streamId === 11 && (frame.type === "done" || frame.type === "error")))
        .toMatchObject([{ type: "error" }]);
      await act(async () => {
        const generation = queue.current().generation;
        queue.command({ kind: "resume", generation }, false);
        queue.command({ kind: "add", mode: "queue", generation, text: "After failure" }, false);
        await activity.activeTurn();
      });
      expect(view.entries()).toContainEqual(expect.objectContaining({ messageId: "after-failure-row", text: NEXT }));
      expect(view.streaming()).toBe(false);
      return;
    }
    const ready = deferred<TurnCallbacks>();
    const finish = deferred<void>();
    const abortController = new AbortController();
    const queue = new ConversationInputBinding(() => 1, {
      getSessionId: () => SESSION_ID,
      isCurrent: () => true, isReady: () => true, isHeld: () => false, isBusy: () => true,
      isTurnRunning: () => true,
      send: () => false, publish: () => {}, stop: () => abortController.abort(),
    });
    const first = FIRST + (scenario.firstSuffix ?? "");
    const firstStream = 10;
    const entered = deferred<void>();
    const successful = { ok: true, result: {} } as const;
    const refused = { ok: false, error: "streaming-active" } as const;
    const dropped = path === TerminalPath.OwnerRevoked || (path === TerminalPath.QueueInterrupt && !scenario.guide);
    let dispatch!: (event: PlatformConversationEvent) => void;
    let pending!: Promise<void>;
    let earlyRun: Promise<unknown> | undefined;
    let nextRoundIndex = 0;
    const commit = (callbacks: TurnCallbacks, text: string, messageId: string, options?: Parameters<typeof round>[3]) =>
      round(callbacks, text, messageId, { ...options, roundIndex: nextRoundIndex++ });
    await act(async () => {
      pending = view.send("Start", async () => {
        dispatch = view.sink(firstStream);
        if (path === TerminalPath.PreEntryCancel) {
          const activity = createConversationActivityCoordinator();
          const runTurn = vi.fn();
          const deps = { conversationLoop: { getSessionId: () => SESSION_ID, runTurn } } as unknown as IpcDeps;
          const preparing = handleChatSend(deps, { input: "Start", inputOrigin: "user-keyboard", userActivation: true }, {
            allocateStreamId: () => firstStream, createStreamEventSink: () => dispatch,
            trackStreamTurn: activity.trackTurn, onTurnSettled: activity.onTurnSettled,
            abortSignal: abortController.signal,
          });
          view.setQuestion("Next draft");
          abortController.abort();
          const result = await preparing;
          expect(runTurn).not.toHaveBeenCalled();
          return "error" in result ? { ok: false, error: result.error } : { ok: true, result };
        }
        entered.resolve();
        const completion = deferTurnCompletion(dispatch);
        const loop = { async runTurn(_input: string, callbacks: TurnCallbacks, signal: AbortSignal): Promise<TurnResult> {
          if (scenario.toolFirst) {
            callbacks.onTextDelta?.("Tool narration");
            commit(callbacks, "Tool narration", "tool-row", { hasToolCalls: true, stopReason: "tool_use" });
            const tool = { groupId: "tools", toolUseId: "inspect", displayOrder: 0 };
            callbacks.onToolStart?.("inspect", {}, tool);
            callbacks.onToolEnd?.("inspect", "Found file", false, tool, undefined, 1);
          }
          if (!scenario.control) {
            callbacks.onTextDelta?.(first);
            commit(callbacks, first, "first-row", { continuesForGuidance: true });
          }
          ready.resolve(callbacks);
          await finish.promise;
          if (scenario.reject && !scenario.afterRun && (path === TerminalPath.OwnedInvokeFailure || path === TerminalPath.HostExecutionThrow || path === TerminalPath.Superseded)) {
            throw new Error("Execution failed");
          }
          return {
            text: scenario.second === "answer" ? NEXT : "", toolCalls: [], route: scenario.command ? "command" : "chat",
            stopReason: signal.aborted ? "interrupted" : scenario.result ?? "end_turn", ...(path === TerminalPath.OwnerRevoked ? { projectWorkRevoked: true } : {}),
          };
        } } as unknown as ConversationLoop;
        const running = runStreamedTurn(loop, "Start", completion.sink, { settingsService, inputOrigin: "user-keyboard", abortSignal: abortController.signal });
        if (!isMain && path === TerminalPath.PreAdmissionRefusal) {
          earlyRun = running.finally(completion.publish);
          return successful;
        }
        try {
          queue.observeOutcome(await running);
          if (scenario.afterRun) throw new Error("Post-turn work failed");
          return path === TerminalPath.OwnedInvokeFailure && scenario.refuse ? refused : successful;
        } finally {
          if (path !== TerminalPath.OwnedInvokeFailure && path !== TerminalPath.Superseded) completion.publish();
        }
      });
    });
    if (path === TerminalPath.PreEntryCancel) {
      await act(async () => pending);
      expect(view.draft()).toBe("Next draft");
      // An interrupted invoke before the loop started did not accept the
      // optimistic row. The new draft wins and the original stays recoverable.
      expect(view.entries()).toMatchObject([{ kind: "assistant", text: t("formatIpcError.turnStoppedBeforeStart") }]);
      expect(getRefusedDrafts(SESSION_ID)).toMatchObject([{ question: "Start", error: "turn-cancelled-before-start" }]);
      expect.soft(view.streaming()).toBe(false);
      expect.soft(view.wire).toMatchObject([{ type: "done", streamId: firstStream }]);
      const signals = new TurnSignalTracker("main");
      signals.noteUserStop();
      for (const frame of view.wire) expect(signals.observe(frame)).toBeNull();
      signals.observe({ type: "text", streamId: firstStream + 1 });
      expect(signals.observe({ type: "done", streamId: firstStream + 1 })).toMatchObject({ id: "turnFinished" });
      return;
    }
    await entered.promise;
    const callbacks = await ready.promise;
    const rendered = render(transcript(view.entries(), true, isMain));
    if (!scenario.control) {
      expect(rendered.getAllByText(first).every(node => node.closest('[data-testid="work-group"]') === null)).toBe(true);
      expect(rendered.getAllByText(first)).toHaveLength(3);
      expect(view.entries().find(row => row.kind === "assistant" && row.text === first)).toMatchObject({ messageId: "first-row" });
    }
    await act(async () => {
      if (scenario.checkpoint) {
        dispatch({ kind: "compaction.completed", removedMessages: 1, freedTokens: 100, estimatedAfter: 40, ownerDetail: {} });
      }
      if (scenario.second === "tool") {
        callbacks.onTextDelta?.("Tool narration");
        if (scenario.guide) deliver(callbacks);
        commit(callbacks, "Tool narration", "tool-row", { hasToolCalls: true, stopReason: "tool_use" });
      }
      if (scenario.partial && path !== TerminalPath.PlainStop && scenario.guide) deliver(callbacks);
      if (scenario.partial) callbacks.onTextDelta?.(PARTIAL);
      if (scenario.partial && path === TerminalPath.PlainStop && scenario.guide) deliver(callbacks);
      if (scenario.second === "answer") {
        callbacks.onReasoningDelta?.("Continuation thought");
        callbacks.onTextDelta?.(NEXT);
        if (scenario.guide) deliver(callbacks);
        if (scenario.toolFirst) deliver(callbacks, "Keep the examples", "second-steer");
        commit(callbacks, NEXT, "second-row", { thought: "Continuation thought" });
        dispatch({ kind: "usage.reported", ownerDetail: SUMMARY });
      } else if (scenario.second === "reasoning") {
        callbacks.onReasoningDelta?.("Consider the options");
        deliver(callbacks);
        commit(callbacks, "", "reasoning-row", { thought: "Consider the options" });
        callbacks.onReasoningDelta?.("Need more details");
        commit(callbacks, "", "nudge-row", { thought: "Need more details" });
      } else if (scenario.second === "empty") {
        if (scenario.guide) deliver(callbacks);
        commit(callbacks, "", "empty-row");
      } else if (scenario.guide && !scenario.partial && scenario.second !== "tool" && scenario.result !== "interrupted") {
        deliver(callbacks);
      }
      if (scenario.notice) {
        callbacks.onError?.("Turn failed", scenario.notice === "cap" ? undefined : scenario.notice);
      }
    });
    let settleSuccessor: (() => void) | undefined;
    switch (path) {
      case TerminalPath.Completed:
      case TerminalPath.ReportedFailure:
      case TerminalPath.NonAnswerReturn:
      case TerminalPath.OwnedInvokeFailure:
      case TerminalPath.HostExecutionThrow:
        break;
      case TerminalPath.QueueInterrupt:
        expect(queue.command({ kind: "interrupt", generation: queue.current().generation, ids: [], draft: { text: NEXT_PROMPT } }, false, receivedKeyboardIntent())).toMatchObject({ ok: true });
        expect(abortController.signal.aborted).toBe(true);
        break;
      case TerminalPath.PlainStop:
        if (scenario.reject) view.abort.mockRejectedValueOnce(new Error("Abort invoke failed"));
        if (scenario.refuse) view.abort.mockResolvedValueOnce(refused);
        await act(async () => {
          await view.stop();
          if (!scenario.refuse && !scenario.reject) dispatch({ kind: "turn.completed", interrupted: true });
        });
        break;
      case TerminalPath.PreAdmissionRefusal:
        await act(async () => view.send(NEXT_PROMPT, async () => refused, true));
        expect(view.streaming()).toBe(true);
        expect(view.entries().find(row => row.kind === "assistant" && row.text === PARTIAL)).toMatchObject({ streaming: true });
        break;
      case TerminalPath.Superseded:
        if (scenario.hostSuccessor) {
          await act(async () => {
            if (scenario.hostSuccessor === "interrupt") view.armInterrupt();
            else dispatch({ kind: "turn.completed" });
            const next = view.sink(firstStream + 1, "host-queued-send");
            next({
              kind: "user.message",
              origin: scenario.hostSuccessor === "interrupt" ? "user-keyboard" : "queue-auto",
              ownerDetail: {
                text: NEXT_PROMPT, messageId: "next-user", hostSubmitted: true,
                queueDelivery: scenario.hostSuccessor === "interrupt" ? "interrupt" : "queue",
              },
            });
            next({ kind: "assistant.text.delta", text: "Successor" });
            settleSuccessor = () => {
              next({ kind: "assistant.text.delta", text: " text" });
              next({ kind: "turn.completed" });
            };
          });
          break;
        }
        await act(async () => {
          await view.send(NEXT_PROMPT, async () => {
            const next = view.sink(firstStream + 1);
            next({ kind: "user.message", origin: "user-keyboard", ownerDetail: { text: NEXT_PROMPT, messageId: "next-user" } });
            next({ kind: "assistant.text.delta", text: "Successor text" });
            next({ kind: "turn.completed" });
            return successful;
          });
          dispatch({ kind: "turn.completed", interrupted: true });
          dispatch({ kind: "turn.completed", interrupted: true });
          dispatch({ kind: "turn.error", ownerDetail: { message: LATE } });
        });
        break;
      case TerminalPath.OwnerRevoked:
        expect(queue.command({ kind: "add", generation: queue.current().generation, mode: "queue", text: NEXT_PROMPT }, false)).toMatchObject({ ok: true });
        await act(async () => { await view.replace(); });
        break;
      default: {
        const exhaustive: never = path;
        throw new Error(`Unexpected path: ${exhaustive}`);
      }
    }
    await act(async () => {
      if (dropped) callbacks.onGuidanceDropped?.(STEER, "turn-ended");
      finish.resolve();
      await pending;
      await earlyRun;
    });
    if (settleSuccessor) {
      await waitFor(() => expect(view.entries().find(row => row.kind === "assistant" && row.text === "Successor"))
        .toMatchObject({ streaming: true }));
      expect(view.streaming()).toBe(true);
      await act(async () => { settleSuccessor?.(); });
      expect(view.streaming()).toBe(false);
    }
    const entries = view.entries();
    rendered.rerender(transcript(entries, view.streaming(), isMain));
    if (path === TerminalPath.OwnerRevoked) {
      expect(entries).toEqual([]);
      expect(queue.current().snapshot()).toMatchObject({ retired: true, rows: [] });
      expect(view.wire.at(-1)).toMatchObject({ type: "done", projectWorkRevoked: true, interrupted: true });
      return;
    }
    if (scenario.control) {
      const visible = scenario.second === "answer" ? NEXT : PARTIAL;
      expect(rendered.getAllByText(visible)).toHaveLength(3);
      if (path === TerminalPath.PlainStop) {
        expect(entries.find(row => row.kind === "assistant" && row.text === PARTIAL))
          .toMatchObject({ streaming: false, interrupted: true });
        expect(rendered.queryAllByTitle(t("turnActionBar.retryButton"))).toHaveLength(isMain ? 3 : 0);
      }
      return;
    }
    const firstRows = entries.filter(row => row.kind === "assistant" && row.text === first);
    expect(firstRows).toMatchObject([{ messageId: "first-row", streaming: false }]);
    expect(firstRows[0]).not.toHaveProperty("interrupted");
    expect(rendered.getAllByText(first)).toHaveLength(3);
    expect(rendered.getAllByText(first).every(node => node.closest('[data-testid="work-group"]') === null)).toBe(true);
    expect(rendered.queryByText(LATE)).toBeNull();
    expect(entries.some(row => row.kind === "assistant" && row.text === "<s")).toBe(false);
    if (dropped) expect(entries.some(row => row.kind === "user" && row.text === STEER)).toBe(false);
    if (path === TerminalPath.QueueInterrupt) expect(view.wire.at(-1)).toMatchObject({ type: "done", interrupted: true });
    if (scenario.partial && (path === TerminalPath.QueueInterrupt || path === TerminalPath.PlainStop || path === TerminalPath.Superseded)) {
      expect(entries.find(row => row.kind === "assistant" && row.text === PARTIAL))
        .toMatchObject({ streaming: false, interrupted: true });
    }
    if (path === TerminalPath.Superseded) expect(rendered.getAllByText("Successor text")).toHaveLength(3);
    if (scenario.hostSuccessor) {
      const label = t(scenario.hostSuccessor === "interrupt" ? "chatView.sentNow" : "chatView.sentAfterResponse");
      expect(rendered.getAllByText(label)).toHaveLength(3);
      expect(rendered.queryByText("queue-auto")).toBeNull();
      expect(rendered.queryByTestId("user-message-origin-badge")).toBeNull();
    }
    if (isMain && scenario.guide && scenario.second !== "answer" && path !== TerminalPath.Superseded) {
      expect(rendered.queryAllByTitle(t("turnActionBar.retryButton"))).toHaveLength(0);
    }
    if (scenario.second === "answer") {
      if (isMain) {
        expect(rendered.queryAllByTitle(t("turnActionBar.retryButton"))).toHaveLength(scenario.afterRun ? 0 : 3);
        for (const card of rendered.getAllByText(first)) {
          expect(card.closest("[data-chat-entry-index]")?.querySelector(`[title="${t("turnActionBar.retryButton")}"]`)).toBeNull();
        }
      }
      expect(entries.filter(row => row.kind === "assistant" && row.text === NEXT)).toMatchObject([{ messageId: "second-row" }]);
      const assertOrder = () => {
        const firstCards = rendered.getAllByText(first);
        const steerRows = rendered.getAllByText(STEER);
        const secondCards = rendered.getAllByText(NEXT);
        expect(secondCards).toHaveLength(3);
        for (const [index, firstCard] of firstCards.entries()) {
          expect(firstCard.compareDocumentPosition(steerRows[index]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
          expect(steerRows[index].compareDocumentPosition(secondCards[index]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        }
      };
      assertOrder();
      expect(rendered.getAllByText(t("chatView.steered"))).toHaveLength(scenario.toolFirst ? 6 : 3);
      expect([...indexTurnSummaries(entries).keys()]).toEqual([entries.findLastIndex(row => row.kind === "user")]);
      const history: GenericMessage[] = [{ role: "user", content: "Start" }];
      if (scenario.toolFirst) {
        history.push(
          { role: "assistant", content: "Tool narration", meta: { messageId: "tool-row" }, toolCalls: [{ id: "inspect", name: "inspect", input: {} }] },
          { role: "tool_result", toolName: "inspect", toolUseId: "inspect", content: "Found file" },
        );
        expect(entries.findIndex(row => row.kind === "tool_group")).toBeLessThan(entries.findIndex(row => row.kind === "user" && row.text === STEER));
      }
      history.push(
        { role: "assistant", content: first, meta: { messageId: "first-row" } },
        { role: "user", content: STEER, meta: { messageId: "steer-row", steering: true } },
      );
      if (scenario.toolFirst) history.push({ role: "user", content: "Keep the examples", meta: { messageId: "second-steer", steering: true } });
      history.push({ role: "assistant", content: NEXT, meta: { messageId: "second-row" } });
      const reload = historyToEntries(history.map(serializeHistoryMessage));
      rendered.rerender(transcript(reload, false, isMain));
      assertOrder();
      if (isMain) expect(rendered.queryAllByTitle(t("turnActionBar.retryButton"))).toHaveLength(3);
    }
    if (path === TerminalPath.Superseded) expect(rendered.queryByText(/Execution failed/)).toBeNull();
  });
});
