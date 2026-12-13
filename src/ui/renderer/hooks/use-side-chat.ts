/** Side chat uses shared transcript reducers but subscribes only to its dedicated stream channel; adopt stream ids from
 * matching preludes and drop stale frames before reduction. User sends interrupt, queue drains do not; approval requests
 * remain in the global gate. */
import { ReplyTurnTracker } from "../onboarding/guide-signals.js";
import type { FirstReplyCredit } from "./use-first-reply-credit.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { t } from "../../../i18n/runtime.js";
import {
  applyReasoningDelta,
  applyTranscriptFrame,
  isNewerChatStream,
  TranscriptBoundaries,
  dropPendingLlmStatusAssistant,
  finalizeStreamingAssistant,
  finalizeStreamingReasoning,
  isTranscriptFrame,
  markTurnAssistantInterrupted,
  setAssistantError,
  upsertStreamingAssistant,
  type ChatEntry,
  type ChatStreamEvent,
} from "../../../lib/chat-stream-state.js";
import { formatLlmStatusMessage } from "../../../lib/llm-status-message.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import type { UserContentPart } from "../../../engine/llm/types.js";
import type { PaneChatSurface } from "../../../shared/browser-surface.js";
import type { SerializedHistoryMessage } from "../../../shared/chat-history.js";
import { formatIpcError } from "../format-ipc-error.js";
import { historyToEntries } from "../utils/history.js";
import { indexTurnSummaries } from "../utils/index-turn-summaries.js";
import type { TurnSummary } from "../components/TranscriptRenderer.js";
import type { AveApi } from "../types.js";
import { errorMessage } from "../../../shared/error-message.js";
import { sideChatFailureNotice, type SideChatOperationFailure } from "../../../shared/side-chat-operation.js";
import { parseTabId } from "../../../shared/tab-id.js";
import type { UserKeyboardIntentSnapshot } from "../../../shared/chat-origin.js";
import { notifyWorkspaceFilesChangedByStream } from "../utils/workspace-files-signal.js";

interface SideChatSendOptions {
  /** Checks that the submitted composer still owns the target after a pending turn settles. */
  canSend?: () => boolean;
  /** Vision / resource parts composed from the composer's attachments. */
  attachments?: UserContentPart[];
  /** Badge on the user bubble: a drained queue row, or an interrupting send. */
  injectHint?: "queue" | "interrupt";
  /**
   * `queue-auto` is the end-of-turn queue drain: it follows the turn that just
   * closed and must not stop anything. Every other send is the user's own
   * gesture (Enter when idle, ⌘⏎, Esc-inject, a row's "send now") and, when a
   * turn is still running, interrupts it first — the main composer's rule.
   */
  inputOrigin?: "queue-auto";
  sendRequestId?: string;
  /** The gesture's one-shot keyboard intent for a user send; preload consumes it and main verifies it. A queue drain has none. */
  userIntent?: UserKeyboardIntentSnapshot;
  /** The pane tab this chat is bound to (a pane's own chat), named on every turn. */
  surface?: PaneChatSurface;
  /** The conversation this side chat belongs to. Sent on every turn; the host records it once, on the turn that first gives
   * the side chat a file, and the sidebar lists the row under that conversation. */
  originSessionId?: string;
  /** Queue delivery ownership settles only after the host proves admission or refusal. */
  onAccepted?: () => void;
  onRefused?: () => void;
}

export interface UseSideChat {
  entries: ChatEntry[];
  /** Getting Started's first-reply credit this chat holds until its view shows the reply (see `useFirstReplyCredit`). */
  replyCredit: FirstReplyCredit;
  turnSummaryByTurnStart: Map<number, TurnSummary>;
  isStreaming: boolean;
  sessionId: string | null;
  draftOwnerToken: symbol;
  getSessionIdentity: () => symbol | undefined;
  beginPaneReset: () => (() => void) | null;
  send: (text: string, opts?: SideChatSendOptions) => Promise<void>;
  newSession: () => Promise<void>;
  loadSession: (sessionId: string) => Promise<void>;
  /** Show a stored conversation without moving the host's side loop: a pane chat reopening on its pane's conversation. Its
   * next turn moves the loop. */
  restore: (sessionId: string, messages: SerializedHistoryMessage[]) => void;
  /** Show nothing and hold no session: the next turn starts a fresh one. */
  clear: () => void;
  abort: () => Promise<void>;
  /**
   * Stale-frame verdict for one side-chat stream frame, shared with every other
   * subscriber on this channel (the message queue) so they agree on which turn
   * a frame belongs to. Calling it ADOPTS the streamId of a matching user prelude,
   * which is idempotent for a given frame however many subscribers ask.
   */
  isCurrentTurnEvent: (event: ChatStreamEvent) => boolean;
}

export interface UseSideChatOptions {
  retainRail?: boolean;
  onProviderFallback?: (message: string) => void;
  /** Acquires ownership on an accepted send, new or load, including the same session. */
  onSessionBound?: (sessionId: string) => void;
  /** Pane lifetime follows its tab, including while its view is unmounted. */
  paneTabId?: string | undefined;
}

interface SessionChangeIntent {
  generation: number;
  previous: SessionChangeIntent | null;
  state: "pending" | "accepted" | "refused" | "failed";
  applied: boolean;
  applyResult?: () => { historyReplaced: boolean };
  refusalMessage?: string;
  refusalNotice?: "operation-error" | "stream-error";
  refusalPaneTabId?: string;
  refusedSends?: Array<{ userEntry: ChatEntry; message: string; systemNotice: "operation-error" | "stream-error"; noticePaneTabId?: string | undefined }>;
}

type SessionChangeResult = Awaited<ReturnType<NonNullable<AveApi["sideChat"]>["new" | "load"]>>;

interface SideChatSnapshot {
  entries: ChatEntry[];
  isStreaming: boolean;
  /** A turn of this chat succeeded and Getting Started has not been told yet: the view announces it once it shows the reply. */
  replyCreditPending: boolean;
  sessionId: string | null;
  draftOwnerToken: symbol;
}

function runtimeRef<T>(current: T): { current: T } {
  return { current };
}

/** The tab owns the transcript and stream subscription; mounting a view only subscribes to its snapshot. */
function createSideChatRuntime(retained: boolean) {
  const runtime = {
    retained,
    hydrated: false,
    snapshot: { entries: [], isStreaming: false, replyCreditPending: false, sessionId: null, draftOwnerToken: Symbol() } as SideChatSnapshot,
    listeners: new Set<() => void>(),
    unsubscribe: null as (() => void) | null,
    sessionIdRef: runtimeRef<string | null>(null),
    viewMountedRef: runtimeRef(true),
    activeSendRequestIdRef: runtimeRef<string | null>(null),
    activeUserEntryRef: runtimeRef<ChatEntry | null>(null),
    boundSendRequestIdRef: runtimeRef<string | null>(null),
    sendGenerationRef: runtimeRef(0),
    generationSequenceRef: runtimeRef(0),
    sessionChangeIntentRef: runtimeRef<SessionChangeIntent | null>(null),
    pendingSendRef: runtimeRef<ReturnType<NonNullable<AveApi["sideChat"]>["send"]> | null>(null),
    pendingAdmissionRef: runtimeRef(new Map<string, () => void>()),
    onSessionBoundRef: runtimeRef<UseSideChatOptions["onSessionBound"]>(undefined),
    streamRef: runtimeRef(""),
    thoughtRef: runtimeRef(""),
    finalAssistantRoundClosedRef: runtimeRef(false),
    terminalStreamClosedRef: runtimeRef<"error" | "done" | null>(null),
    boundaries: new TranscriptBoundaries(),
    activeStreamIdRef: runtimeRef<number | null>(null),
    activeStreamSessionIdRef: runtimeRef<string | null>(null),
    maxStreamIdRef: runtimeRef<number>(-1),
    isStreamingRef: runtimeRef(false),
  };
  let attachmentOwnerToken = runtime.snapshot.draftOwnerToken;
  let paneResetPending = false;
  const update = (patch: Partial<SideChatSnapshot>) => {
    runtime.snapshot = { ...runtime.snapshot, ...patch };
    for (const listener of runtime.listeners) listener();
  };
  return Object.assign(runtime, {
    read: () => runtime.snapshot,
    subscribe: (listener: () => void) => {
      runtime.listeners.add(listener);
      return () => { runtime.listeners.delete(listener); };
    },
    setEntries: (next: ChatEntry[] | ((previous: ChatEntry[]) => ChatEntry[])) => {
      update({ entries: typeof next === "function" ? next(runtime.snapshot.entries) : next });
    },
    setIsStreaming: (isStreaming: boolean) => update({ isStreaming }),
    setReplyCreditPending: (replyCreditPending: boolean) => {
      if (runtime.snapshot.replyCreditPending !== replyCreditPending) update({ replyCreditPending });
    },
    // First binding keeps the composer owner, including pending attachments.
    getSessionIdentity: () => paneResetPending ? undefined : attachmentOwnerToken,
    beginPaneReset: () => {
      if (paneResetPending) return null;
      attachmentOwnerToken = Symbol();
      paneResetPending = true;
      return () => { paneResetPending = false; };
    },
    setSessionId: (sessionId: string | null, replaceDraftOwner = true) => {
      if (replaceDraftOwner) attachmentOwnerToken = Symbol();
      update(replaceDraftOwner ? { sessionId, draftOwnerToken: attachmentOwnerToken } : { sessionId });
    },
  });
}

type SideChatRuntime = ReturnType<typeof createSideChatRuntime>;
const paneChats = new WeakMap<NonNullable<AveApi["sideChat"]>, Map<string, SideChatRuntime>>();
const railChats = new WeakMap<AveApi, SideChatRuntime>();
const activeRailChats = new WeakMap<NonNullable<AveApi["sideChat"]>, SideChatRuntime>();

export function releaseRailChat(api: AveApi): void {
  const rail = railChats.get(api);
  if (!rail) return;
  rail.viewMountedRef.current = false;
  rail.pendingAdmissionRef.current.clear();
  rail.unsubscribe?.();
  rail.unsubscribe = null;
  railChats.delete(api);
  if (api.sideChat && activeRailChats.get(api.sideChat) === rail) activeRailChats.delete(api.sideChat);
}

function acquirePaneChat(api: NonNullable<AveApi["sideChat"]>, tabId: string): SideChatRuntime {
  let chats = paneChats.get(api);
  if (!chats) {
    chats = new Map();
    paneChats.set(api, chats);
  }
  let runtime = chats.get(tabId);
  if (!runtime) {
    runtime = createSideChatRuntime(true);
    chats.set(tabId, runtime);
  }
  return runtime;
}

/** Closing a surface retires its renderer subscription; the host owns ending the closed tab's turn. */
export function prunePaneChats(api: NonNullable<AveApi["sideChat"]>, liveTabIds: ReadonlySet<string>): void {
  const chats = paneChats.get(api);
  if (!chats) return;
  for (const [tabId, runtime] of chats) {
    if (liveTabIds.has(tabId)) continue;
    runtime.viewMountedRef.current = false;
    runtime.sendGenerationRef.current = ++runtime.generationSequenceRef.current;
    runtime.onSessionBoundRef.current = undefined;
    runtime.unsubscribe?.();
    chats.delete(tabId);
  }
}

function refusalPaneTabId(failure: SideChatOperationFailure): string | undefined {
  return failure.error === "session-open-in-pane" && typeof failure.paneTabId === "string" && parseTabId(failure.paneTabId) !== null
    ? failure.paneTabId : undefined;
}

export function useSideChat(api: AveApi, options?: UseSideChatOptions): UseSideChat {
  const sideChat = api.sideChat;
  const railScope = options?.retainRail && options.paneTabId === undefined && sideChat ? api : undefined;
  const railApi = railScope?.sideChat;
  const runtime = useMemo(() => {
    if (sideChat && options?.paneTabId !== undefined) return acquirePaneChat(sideChat, options.paneTabId);
    if (!railScope) return createSideChatRuntime(false);
    const existing = railChats.get(railScope);
    if (existing) return existing;
    const rail = createSideChatRuntime(true);
    railChats.set(railScope, rail);
    return rail;
  }, [sideChat, options?.paneTabId, railScope]);
  const { entries, isStreaming, replyCreditPending, sessionId, draftOwnerToken } = useSyncExternalStore(runtime.subscribe, runtime.read, runtime.read);
  const replyCredit = useMemo<FirstReplyCredit>(
    () => ({ pending: replyCreditPending, settle: () => runtime.setReplyCreditPending(false) }),
    [replyCreditPending, runtime],
  );
  const { setEntries, setIsStreaming, setSessionId } = runtime;
  const sessionIdRef = runtime.sessionIdRef;
  const viewMountedRef = runtime.viewMountedRef;
  const activeSendRequestIdRef = runtime.activeSendRequestIdRef;
  const activeUserEntryRef = runtime.activeUserEntryRef;
  const boundSendRequestIdRef = runtime.boundSendRequestIdRef;
  // Invoke replies can outlive the terminal frame. A deliberate stream reset supersedes their generation; refused
  // replacements restore the prior one.
  const sendGenerationRef = runtime.sendGenerationRef;
  // Restoring an intent must never reuse a generation already issued to a different request whose reply may still be
  // pending.
  const generationSequenceRef = runtime.generationSequenceRef;
  const sessionChangeIntentRef = runtime.sessionChangeIntentRef;
  const pendingSendRef = runtime.pendingSendRef;
  const onSessionBoundRef = runtime.onSessionBoundRef;
  useLayoutEffect(() => {
    onSessionBoundRef.current = options?.onSessionBound;
    if (runtime.retained && sessionIdRef.current !== null && (!railApi || activeRailChats.get(railApi) === runtime)) {
      options?.onSessionBound?.(sessionIdRef.current);
    }
    return () => {
      if (onSessionBoundRef.current === options?.onSessionBound) onSessionBoundRef.current = undefined;
    };
  }, [runtime, options?.onSessionBound, railApi, sessionIdRef, onSessionBoundRef]);
  const recordSessionId = useCallback((next: string, acquired = true, fromSend = false) => {
    const previous = sessionIdRef.current;
    const changed = previous !== next;
    if (changed) {
      sessionIdRef.current = next;
      const bindsUnboundComposer = fromSend && previous === null;
      setSessionId(next, !bindsUnboundComposer);
    }
    if (changed || acquired) {
      if (railApi) activeRailChats.set(railApi, runtime);
      onSessionBoundRef.current?.(next);
    }
  }, [runtime, railApi, sessionIdRef, setSessionId, onSessionBoundRef]);

  // Stream-accumulator refs — mirror the main hook so `assistant_round` / `done` can finalize the streamed body / thought
  // exactly as the main transcript does.
  const streamRef = runtime.streamRef;
  const thoughtRef = runtime.thoughtRef;
  // Final assistant text is canonical at assistant_round(end_turn). Later deltas in the same stream are protocol tail noise,
  // not a new response.
  const finalAssistantRoundClosedRef = runtime.finalAssistantRoundClosedRef;
  const terminalStreamClosedRef = runtime.terminalStreamClosedRef;

  // Adopt monotonic streamId only from a matching prelude; deliberate send/abort/session transitions re-arm the guard, while
  // done/error must not change its dispatch-time verdict.
  const activeStreamIdRef = runtime.activeStreamIdRef;
  const activeStreamSessionIdRef = runtime.activeStreamSessionIdRef;
  // Highest streamId ever adopted. Because main allocates ids monotonically, a
  // straggler frame from a JUST-FINISHED turn carries a LOWER id than the next
  // turn's — after a re-arm we must adopt only a strictly-greater id so such a
  // straggler can never be mistaken for the new turn's first frame.
  const maxStreamIdRef = runtime.maxStreamIdRef;
  // Update isStreaming and its ref through the same setter so interrupt checks cannot observe pre-commit stale state.
  const isStreamingRef = runtime.isStreamingRef;
  const setStreaming = useCallback((next: boolean) => {
    isStreamingRef.current = next;
    if (!next) {
      activeSendRequestIdRef.current = null;
      activeUserEntryRef.current = null;
      boundSendRequestIdRef.current = null;
    }
    setIsStreaming(next);
  }, [runtime]);

  // Empty the stream accumulators. Says nothing about which turn is current — frame handlers use this so that judging a
  // frame stays a pure read of the guard (see `isCurrentTurnEvent`).
  const resetStreamAccumulators = useCallback(() => {
    streamRef.current = "";
    thoughtRef.current = "";
    finalAssistantRoundClosedRef.current = false;
  }, [runtime]);

  // …and abandon the turn on top of that: the guard is re-armed so the NEXT
  // turn's matching prelude adopts its own streamId. Only the deliberate transitions
  // do this — starting a turn, stopping one, swapping sessions — never a frame
  // handler.
  const resetStreamState = useCallback(() => {
    sendGenerationRef.current = ++generationSequenceRef.current;
    resetStreamAccumulators();
    activeStreamIdRef.current = null;
    activeStreamSessionIdRef.current = null;
    terminalStreamClosedRef.current = null;
    activeSendRequestIdRef.current = null;
    activeUserEntryRef.current = null;
    boundSendRequestIdRef.current = null;
  }, [resetStreamAccumulators]);

  // Rail teardown retires pending continuations before cancelling its request. A pane retains the same runtime until the
  // surface tab closes, so changing the visible pane cannot cancel its turn.
  useEffect(() => {
    viewMountedRef.current = true;
    return () => {
      if (runtime.retained) return;
      viewMountedRef.current = false;
      runtime.pendingAdmissionRef.current.clear();
      const sendRequestId = activeSendRequestIdRef.current;
      const streaming = isStreamingRef.current;
      resetStreamState();
      sessionChangeIntentRef.current = null;
      if (streaming && sendRequestId !== null) {
        void api.sideChat?.abort(sendRequestId).catch(() => undefined);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, resetStreamState]);

  // Transcript and queue share one idempotent stale-frame verdict; never re-arm inside frame handlers or cache by frame
  // identity because subscribers receive separate copies.
  const isCurrentTurnEvent = useCallback(
    (event: ChatStreamEvent): boolean => {
      if (!viewMountedRef.current) return false;
      if (event.type === "user_message" && (
        activeSendRequestIdRef.current === null
        || event.sendRequestId !== activeSendRequestIdRef.current
        || typeof event.sessionId !== "string" || event.sessionId.trim().length === 0
      )) {
        // A peer's prelude must not adopt its stream or let its tail settle this view's pending send. Remember the id when the
        // guard re-arms.
        if (typeof event.streamId === "number") {
          maxStreamIdRef.current = Math.max(maxStreamIdRef.current, event.streamId);
        }
        return false;
      }
      if (activeStreamIdRef.current === null) {
        // A view mounted mid-turn may never have seen a peer's prelude. Its remaining frames cannot establish ownership of a
        // pending local send.
        if (!isStreamingRef.current || event.type !== "user_message") return false;
        if (!judgeStreamFrame(event, activeStreamIdRef, maxStreamIdRef)) return false;
        activeStreamSessionIdRef.current = event.sessionId!;
        return true;
      }
      if (event.sessionId !== undefined && event.sessionId !== activeStreamSessionIdRef.current) return false;
      return judgeStreamFrame(event, activeStreamIdRef, maxStreamIdRef);
    },
    [runtime],
  );

  // Request-bound admission settles independently of transcript ownership.
  // The stale-frame guard still precedes reducers and session/UI mutations.
  useEffect(() => {
    if (!api.sideChat || runtime.unsubscribe !== null) return;
    // Getting Started credits a reply the side chat showed, tracked apart from every pane stream; the view holds the credit
    // until it shows the reply.
    const sideReplies = new ReplyTurnTracker("side-chat");
    const handleSideStreamEvent = (event: ChatStreamEvent) => {
      // A side chat's tools write project files too: open file lists and viewers ask main again.
      notifyWorkspaceFilesChangedByStream(event);
      if (event.type === "user_message" && event.sendRequestId !== undefined
        && typeof event.sessionId === "string" && event.sessionId.trim().length > 0) {
        runtime.pendingAdmissionRef.current.get(event.sendRequestId)?.();
      }
      if (event.type === "user_message" && event.hostSubmitted === true
        && viewMountedRef.current && sessionChangeIntentRef.current === null
        && (!railApi || activeRailChats.get(railApi) === runtime)
        && event.sessionId && event.sessionId === sessionIdRef.current && event.sendRequestId
        && isNewerChatStream(event, maxStreamIdRef.current)) {
        resetStreamState();
        activeSendRequestIdRef.current = event.sendRequestId;
        const delivery = event.queueDelivery ?? (event.origin === "queue-auto" ? "queue" : undefined);
        const entry: ChatEntry = {
          kind: "user", text: event.text ?? "", createdAt: Date.now(),
          ...(delivery ? { injectHint: delivery } : {}),
        };
        activeUserEntryRef.current = entry;
        setEntries(previous => [...previous, entry]);
        setStreaming(true);
      }
      if (!isCurrentTurnEvent(event)) return;
      const terminal = terminalStreamClosedRef.current;
      if (terminal && !(terminal === "error" && event.type === "guidance_dropped")) return;

      const ev = event;
      if (!runtime.boundaries.accept(ev)) return;
      const replyOutcome = sideReplies.observe(ev);
      if (replyOutcome !== null) runtime.setReplyCreditPending(replyOutcome === "succeeded");
      if (ev.type === "user_message") {
        if (isStreamingRef.current
          && activeSendRequestIdRef.current !== null
          && ev.sendRequestId === activeSendRequestIdRef.current
          && typeof ev.sessionId === "string" && ev.sessionId.trim().length > 0) {
          const acquired = boundSendRequestIdRef.current !== ev.sendRequestId;
          boundSendRequestIdRef.current = ev.sendRequestId;
          sessionChangeIntentRef.current = null;
          if (sessionIdRef.current !== null && sessionIdRef.current !== ev.sessionId
            && activeUserEntryRef.current !== null) {
            // A peer can change the window-wide loop between this view's turns. Its accepted prelude must not relabel history from the
            // old session.
            setEntries([activeUserEntryRef.current]);
          }
          recordSessionId(ev.sessionId, acquired, true);
        }
        // The shared stream can reach another view whose own send is pending or idle. Only this request binds ownership; the user
        // bubble is local.
      } else if (ev.type === "llm_status") {
        // A terminal frame has closed this stream. Do not let delayed provider status resurrect a dismissed placeholder after
        // done, error, or abort.
        if (!isStreamingRef.current || finalAssistantRoundClosedRef.current) return;
        const message = formatLlmStatusMessage(ev);
        if (!message) return;
        setEntries((p) => upsertStreamingAssistant(p, message, "status"));
      } else if (ev.type === "text_delta" && ev.text) {
        if (finalAssistantRoundClosedRef.current) return;
        const delta = ev.text;
        streamRef.current += delta;
        const text = streamRef.current;
        setEntries((p) => upsertStreamingAssistant(p, text));
      } else if (ev.type === "reasoning_delta" && ev.text) {
        if (finalAssistantRoundClosedRef.current) return;
        thoughtRef.current += ev.text;
        const thought = thoughtRef.current;
        setEntries((p) => applyReasoningDelta(p, thought));
      } else if (ev.type === "assistant_round") {
        const endsRound = ev.stopReason === "end_turn" && !ev.hasToolCalls;
        if (finalAssistantRoundClosedRef.current) return;
        const thought = ev.thought ?? thoughtRef.current;
        const rawText = ev.text ?? "";
        const finalText = visibleText(detectFromStream(rawText).cleanedText);
        setEntries((p) => {
          let next = finalizeStreamingReasoning(p, thought);
          next = finalizeStreamingAssistant(next, finalText, {
            phase: finalText && endsRound ? "final" : "work",
            overrideText: finalText,
            interrupted: false,
            ...(ev.messageId !== undefined ? { messageId: ev.messageId } : {}),
          });
          return next;
        });
        // Reasoning-only rounds can be nudged into another provider request.
        finalAssistantRoundClosedRef.current = endsRound && !ev.continuesForGuidance
          && (finalText.length > 0 || thought.trim().length === 0);
        streamRef.current = "";
        thoughtRef.current = "";
      } else if (isTranscriptFrame(ev)) {
        setEntries((p) => applyTranscriptFrame(p, ev));
      } else if (ev.type === "compact_failed") {
        setEntries((p) => [...p, { kind: "system", text: t("useChatState.autoCompactFailed") }]);
      } else if (ev.type === "error") {
        terminalStreamClosedRef.current = "error";
        // Read the accumulated thought HERE, not inside the updater: React runs the updater at flush time, by which point the
        // synchronous `resetStreamAccumulators()` below has already emptied the ref.
        const thought = thoughtRef.current;
        setEntries((p) => setAssistantError(p, ev.error || t("useChatState.unknownError"), thought, ev.systemNotice));
        setStreaming(false);
        resetStreamAccumulators();
      } else if (ev.type === "done") {
        terminalStreamClosedRef.current = "done";
        if (!finalAssistantRoundClosedRef.current && (streamRef.current || thoughtRef.current)) {
          const detected = detectFromStream(streamRef.current);
          const finalText = visibleText(detected.cleanedText);
          const thought = thoughtRef.current;
          setEntries((p) => {
            const next = finalizeStreamingReasoning(p, thought);
            return finalizeStreamingAssistant(next, finalText, { overrideText: finalText, interrupted: ev.interrupted });
          });
        } else {
          setEntries(dropPendingLlmStatusAssistant);
        }
        setStreaming(false);
        resetStreamAccumulators();
      }
    };
    const off = api.sideChat.onStream(handleSideStreamEvent);

    // E2E test seam — only exposed when AVE_DEV=1 (same gate + rationale as the
    // main chat's `__aveChatStream`). Playwright side-chat specs use this to
    // inject synthetic tool_start / tool_end / reasoning_delta frames onto the
    // DEDICATED side channel (no live LLM), proving the side transcript renders
    // through the shared TranscriptRenderer identically to the main transcript.
    // Inert in packaged production builds where the launcher never sets the flag.
    const w = window as unknown as {
      ave?: { env?: { isDev?: boolean } };
      __aveSideChatStream?: { _emit: typeof handleSideStreamEvent };
    };
    if (w.ave?.env?.isDev === true) {
      w.__aveSideChatStream = { _emit: handleSideStreamEvent };
    }

    runtime.unsubscribe = () => {
      off();
      runtime.unsubscribe = null;
      if (w.__aveSideChatStream && w.__aveSideChatStream._emit === handleSideStreamEvent) {
        delete w.__aveSideChatStream;
      }
    };
    return () => {
      if (!runtime.retained) runtime.unsubscribe?.();
    };
  }, [runtime, api, resetStreamState, resetStreamAccumulators, isCurrentTurnEvent, recordSessionId, setStreaming, t,
    viewMountedRef, sessionChangeIntentRef, sessionIdRef, maxStreamIdRef, activeSendRequestIdRef, activeUserEntryRef, setEntries, railApi]);

  const onProviderFallbackRef = useRef(options?.onProviderFallback);
  useLayoutEffect(() => { onProviderFallbackRef.current = options?.onProviderFallback; });
  useEffect(() => api.sideChat?.onFallback((payload) => {
    if (!viewMountedRef.current || !isStreamingRef.current || terminalStreamClosedRef.current
      || payload.streamId !== activeStreamIdRef.current) return;
    onProviderFallbackRef.current?.(t("useChatState.fallbackToast", { from: payload.from, to: payload.to }));
  }), [runtime, api.sideChat, t]);

  const abandonTurn = useCallback(() => {
    // Retire the stream before awaiting abort so its trailing done cannot drain onto the replacement turn; preserve partial
    // answers with interrupted status and drop empty ones.
    const thought = thoughtRef.current;
    const sendRequestId = activeSendRequestIdRef.current;
    const streaming = isStreamingRef.current;
    resetStreamState();
    setStreaming(false);
    if (streaming) {
      // The guard now drops closing frames, so settle retained rows locally.
      setEntries((p) => finalizeStreamingAssistant(
        markTurnAssistantInterrupted(finalizeStreamingReasoning(
          dropPendingStreamingAssistant(dropPendingLlmStatusAssistant(p)),
          thought,
        )),
        "",
        { phase: "work" },
      ));
    }
    return { sendRequestId, generation: sendGenerationRef.current };
  }, [resetStreamState, setStreaming]);

  const reportFailure = useCallback((generation: number, message: string, noticePaneTabId?: string, systemNotice: "operation-error" | "stream-error" = "stream-error") => {
    if (!viewMountedRef.current || generation !== sendGenerationRef.current) return;
    setEntries((p) => setAssistantError(p, message, "", systemNotice, noticePaneTabId));
  }, [runtime]);

  const restoreSessionIntent = useCallback((intent: SessionChangeIntent): SessionChangeIntent => {
    let restored = intent;
    while (restored.state === "refused" && restored.previous !== null) {
      const previous = restored.previous;
      if (restored.refusedSends?.length) {
        (previous.refusedSends ??= []).push(...restored.refusedSends);
        restored.refusedSends = undefined;
      }
      restored = previous;
    }
    sendGenerationRef.current = restored.generation;
    sessionChangeIntentRef.current = restored.state === "pending" ? restored : null;
    return restored;
  }, [runtime]);

  const abort = useCallback(async () => {
    if (!viewMountedRef.current || !api.sideChat) return;
    const { sendRequestId, generation } = abandonTurn();
    // Await host abort before sending, but report transport errors instead of throwing after the draft was cleared; the
    // following send can surface a busy-host refusal.
    try {
      if (sendRequestId !== null) {
        const res = await api.sideChat.abort(sendRequestId);
        if (!res.ok) reportFailure(generation, formatIpcError(res.error, undefined), undefined, "operation-error");
      }
    } catch (err) {
      reportFailure(generation, errorMessage(err), undefined, "operation-error");
    }
  }, [api, abandonTurn, reportFailure]);

  const send = useCallback(
    async (text: string, opts?: SideChatSendOptions) => {
      let disposition: "pending" | "accepted" | "refused" = "pending";
      const settleDisposition = (next: "accepted" | "refused", callback?: () => void): void => {
        if (disposition !== "pending") return;
        disposition = next;
        try { callback?.(); }
        catch (error) { console.warn(`[side-chat-send] ${next} callback failed:`, errorMessage(error)); }
      };
      const notifyAccepted = () => settleDisposition("accepted", opts?.onAccepted);
      const notifyRefused = () => settleDisposition("refused", opts?.onRefused);
      const trimmed = text.trim();
      if (!viewMountedRef.current || !api.sideChat) {
        notifyRefused();
        return;
      }
      if (!trimmed && !(opts?.attachments && opts.attachments.length > 0)) {
        notifyRefused();
        return;
      }
      if (isStreamingRef.current && opts?.inputOrigin === "queue-auto" && pendingSendRef.current !== null) {
        // Let the earlier invoke settle before snapshotting it for a queued replacement. Its refusal must not be lost and later
        // restored as live.
        const pendingGeneration = sendGenerationRef.current;
        await pendingSendRef.current.catch(() => undefined);
        if (pendingGeneration !== sendGenerationRef.current) {
          notifyRefused();
          return;
        }
      }
      // A user gesture while a turn is running is an interrupt: stop the running
      // turn and wait for it to settle before the new one goes out, so its
      // closing frames cannot land on the new turn's transcript. The side channel
      // has no `interrupt` flag on send, so the abort is its own round trip.
      if (isStreamingRef.current && opts?.inputOrigin !== "queue-auto") {
        const aborted = abort();
        const abortGeneration = sendGenerationRef.current;
        await aborted;
        if (abortGeneration !== sendGenerationRef.current) {
          notifyRefused();
          return;
        }
      }
      if (opts?.canSend?.() === false) {
        notifyRefused();
        return;
      }
      // What the stream state held before this send re-armed it. A send the
      // host REFUSES creates no turn, so the re-arm has to be undone: whatever
      // turn was streaming is still streaming there, and a guard left re-armed
      // drops the rest of its frames for good — their ids are no longer above
      // the high-water mark, so they can never be adopted again.
      const streamStateBeforeSend = {
        generation: sendGenerationRef.current,
        streaming: isStreamingRef.current,
        sendRequestId: activeSendRequestIdRef.current,
        userEntry: activeUserEntryRef.current,
        sessionChangeIntent: sessionChangeIntentRef.current,
        boundSendRequestId: boundSendRequestIdRef.current,
        activeStreamId: activeStreamIdRef.current,
        activeStreamSessionId: activeStreamSessionIdRef.current,
        terminalStreamClosed: terminalStreamClosedRef.current,
        stream: streamRef.current,
        thought: thoughtRef.current,
        finalAssistantRoundClosed: finalAssistantRoundClosedRef.current,
      };
      // Re-arm the stale-frame guard + clear accumulators: the next turn's matching prelude adopts its streamId (see
      // activeStreamIdRef doc).
      runtime.hydrated = true;
      resetStreamState();
      const sendGeneration = sendGenerationRef.current;
      const sendRequestId = opts?.sendRequestId ?? crypto.randomUUID();
      runtime.pendingAdmissionRef.current.set(sendRequestId, notifyAccepted);
      activeSendRequestIdRef.current = sendRequestId;
      const userEntry: ChatEntry = {
        kind: "user",
        text: trimmed,
        createdAt: Date.now(),
        ...(opts?.injectHint ? { injectHint: opts.injectHint } : {}),
      };
      activeUserEntryRef.current = userEntry;
      setEntries((prev) => [...prev, userEntry]);
      setStreaming(true);
      // The requesting window receives the stream frames; the invoke
      // resolves with the final TurnResult (unused here — the transcript is built
      // from the stream). A rejected/failed result surfaces as an error entry so
      // the transcript never hangs on a permanent spinner.
      let pendingSend: ReturnType<NonNullable<AveApi["sideChat"]>["send"]> | null = null;
      try {
        pendingSend = api.sideChat.send(
          trimmed, opts?.attachments, opts?.originSessionId, sendRequestId, opts?.surface,
          sessionIdRef.current ?? undefined,
          // The true origin: a queue drain is never the user's keyboard; a user send carries its gesture's intent.
          opts?.inputOrigin === "queue-auto"
            ? { inputOrigin: "queue-auto" }
            : { inputOrigin: "user-keyboard", ...(opts?.userIntent ? { userIntent: opts.userIntent } : {}) },
        );
        pendingSendRef.current = pendingSend;
        const result = await pendingSend;
        if (sendGeneration !== sendGenerationRef.current) {
          notifyRefused();
          return;
        }
        if (!result.ok) {
          // Execution failures also return this shape. A matching prelude proves this request started a turn, so its failure cannot
          // revive the prior one.
          if (activeStreamIdRef.current !== null && terminalStreamClosedRef.current) {
            notifyAccepted();
            return;
          }
          // Localize side-chat refusal codes through the same map as main chat.
          const thought = thoughtRef.current;
          const refusalMessage = formatIpcError(result.error, undefined);
          const noticePaneTabId = refusalPaneTabId(result);
          const systemNotice = sideChatFailureNotice(result.error);
          const ownsStream = activeStreamIdRef.current !== null;
          setEntries((p) => ownsStream || !streamStateBeforeSend.streaming
            ? setAssistantError(p, refusalMessage, thought, systemNotice, noticePaneTabId)
            : [...p.filter(entry => entry !== userEntry), ...setAssistantError([], refusalMessage, "", systemNotice, noticePaneTabId)]);
          if (ownsStream) {
            notifyAccepted();
            terminalStreamClosedRef.current = "error";
            setStreaming(false);
            resetStreamAccumulators();
            return;
          }
          setStreaming(streamStateBeforeSend.streaming);
          // No matching prelude was accepted; restore the unstarted replacement.
          sendGenerationRef.current = streamStateBeforeSend.generation;
          activeSendRequestIdRef.current = streamStateBeforeSend.sendRequestId;
          activeUserEntryRef.current = streamStateBeforeSend.userEntry;
          sessionChangeIntentRef.current = streamStateBeforeSend.sessionChangeIntent;
          boundSendRequestIdRef.current = streamStateBeforeSend.boundSendRequestId;
          activeStreamIdRef.current = streamStateBeforeSend.activeStreamId;
          activeStreamSessionIdRef.current = streamStateBeforeSend.activeStreamSessionId;
          terminalStreamClosedRef.current = streamStateBeforeSend.terminalStreamClosed;
          streamRef.current = streamStateBeforeSend.stream;
          thoughtRef.current = streamStateBeforeSend.thought;
          finalAssistantRoundClosedRef.current = streamStateBeforeSend.finalAssistantRoundClosed;
          if (streamStateBeforeSend.sessionChangeIntent !== null) {
            const sessionIntent = restoreSessionIntent(streamStateBeforeSend.sessionChangeIntent);
            (sessionIntent.refusedSends ??= []).push({ userEntry, message: refusalMessage, noticePaneTabId, systemNotice });
            const applied = sessionIntent.applyResult?.();
            if (applied?.historyReplaced && sessionIntent.refusalMessage) {
              reportFailure(sessionIntent.generation, sessionIntent.refusalMessage, sessionIntent.refusalPaneTabId, sessionIntent.refusalNotice);
            }
          }
          notifyRefused();
          return;
        }
        notifyAccepted();
      } catch (err) {
        if (sendGeneration !== sendGenerationRef.current) {
          notifyRefused();
          return;
        }
        // An owned terminal frame has already supplied the execution's outcome.
        if (activeStreamIdRef.current !== null && terminalStreamClosedRef.current) {
          notifyAccepted();
          return;
        }
        notifyRefused();
        // Left raw on purpose: this branch is a transport failure, not a handler code (the handler returns `{ ok: false, error }`
        // above for those), so there is nothing to look up and the message is the only diagnostic.
        const thought = thoughtRef.current;
        setEntries((p) =>
          setAssistantError(
            p,
            errorMessage(err),
            thought,
            "stream-error",
          ),
        );
        setStreaming(false);
        // Delivery is uncertain. Abandon this request so delayed frames cannot revive it as another turn after the transport
        // failure.
        resetStreamState();
      } finally {
        runtime.pendingAdmissionRef.current.delete(sendRequestId);
        if (pendingSendRef.current === pendingSend) pendingSendRef.current = null;
      }
    },
    [runtime, api, abort, reportFailure, resetStreamAccumulators, resetStreamState, restoreSessionIntent, setStreaming],
  );

  const changeSession = useCallback(async (invoke: () => Promise<SessionChangeResult>, clearHistory: boolean) => {
    const previous = sessionChangeIntentRef.current;
    const { generation } = abandonTurn();
    const intent: SessionChangeIntent = {
      generation,
      previous,
      state: "pending",
      applied: false,
    };
    sessionChangeIntentRef.current = intent;
    if (clearHistory) setEntries([]);
    try {
      const res = await invoke();
      intent.state = res.ok ? "accepted" : "refused";
      if (res.ok) {
        intent.applyResult = () => {
          const historyReplaced = "messages" in res;
          if (historyReplaced) {
            const history = historyToEntries(res.messages);
            const pendingUser = activeStreamIdRef.current === null ? activeUserEntryRef.current : null;
            let next = history;
            for (const refused of intent.refusedSends ?? []) {
              next = setAssistantError([...next, refused.userEntry], refused.message, "", refused.systemNotice, refused.noticePaneTabId);
            }
            if (pendingUser !== null && !next.includes(pendingUser)) next = [...next, pendingUser];
            setEntries(next);
          }
          recordSessionId(res.sessionId, !intent.applied);
          intent.applied = true;
          return { historyReplaced };
        };
      }
      // A pending send has not superseded this change until its prelude proves acceptance. Keep the shared candidate across
      // mixed pending intents.
      if ((generation !== sendGenerationRef.current && (!res.ok || sessionChangeIntentRef.current !== intent))
        || !viewMountedRef.current) return;
      if (res.ok) {
        const applied = intent.applyResult!();
        if (intent.refusalMessage && applied.historyReplaced) reportFailure(generation, intent.refusalMessage, intent.refusalPaneTabId, intent.refusalNotice);
        sessionChangeIntentRef.current = null;
      } else {
        const message = intent.refusalMessage ?? formatIpcError(res.error, undefined);
        const noticePaneTabId = intent.refusalPaneTabId ?? refusalPaneTabId(res);
        const systemNotice = intent.refusalNotice ?? sideChatFailureNotice(res.error);
        if (intent.previous !== null) {
          // A refused replacement never changed the host session. Preserve the earlier accepted change, even when its reply has
          // already arrived.
          const restored = restoreSessionIntent(intent.previous);
          if (intent.refusedSends?.length) {
            (restored.refusedSends ??= []).push(...intent.refusedSends);
            intent.refusedSends = undefined;
          }
          restored.refusalMessage = message;
          restored.refusalPaneTabId = noticePaneTabId;
          restored.refusalNotice = systemNotice;
          restored.applyResult?.();
          reportFailure(restored.generation, message, noticePaneTabId, systemNotice);
        } else {
          sessionChangeIntentRef.current = null;
          reportFailure(generation, message, noticePaneTabId, systemNotice);
        }
      }
    } catch (err) {
      intent.state = "failed";
      if (sessionChangeIntentRef.current === intent) sessionChangeIntentRef.current = null;
      reportFailure(generation, errorMessage(err));
    }
  }, [abandonTurn, recordSessionId, reportFailure, restoreSessionIntent]);

  const newSession = useCallback(async () => {
    const sideChat = api.sideChat;
    if (!viewMountedRef.current || !sideChat) return;
    await changeSession(() => sideChat.new(), true);
  }, [api, changeSession]);

  const loadSession = useCallback(
    async (id: string) => {
      const sideChat = api.sideChat;
      if (!viewMountedRef.current || !sideChat) return;
      await changeSession(() => sideChat.load(id), false);
    },
    [api, changeSession],
  );

  const restore = useCallback((id: string, messages: SerializedHistoryMessage[]) => {
    if (!viewMountedRef.current || (runtime.retained && runtime.hydrated)) return;
    runtime.hydrated = true;
    abandonTurn();
    sessionChangeIntentRef.current = null;
    runtime.pendingAdmissionRef.current.clear();
    setEntries(historyToEntries(messages));
    recordSessionId(id);
  }, [runtime, abandonTurn, recordSessionId]);

  const clear = useCallback(() => {
    if (!viewMountedRef.current) return;
    runtime.hydrated = true;
    abandonTurn();
    sessionChangeIntentRef.current = null;
    runtime.pendingAdmissionRef.current.clear();
    setEntries([]);
    sessionIdRef.current = null;
    setSessionId(null);
  }, [runtime, abandonTurn]);

  const turnSummaryByTurnStart = useMemo(
    () => indexTurnSummaries(entries, { includeSubscriptionUsage: false }),
    [entries],
  );

  return {
    entries,
    replyCredit,
    turnSummaryByTurnStart,
    isStreaming,
    sessionId,
    draftOwnerToken,
    getSessionIdentity: runtime.getSessionIdentity,
    beginPaneReset: runtime.beginPaneReset,
    send,
    newSession,
    loadSession,
    restore,
    clear,
    abort,
    isCurrentTurnEvent,
  };
}

/**
 * Does this frame belong to the turn currently on screen? Adopting is part of
 * the answer: the main process allocates side-chat stream ids monotonically and
 * the renderer cannot know a turn's id at `send` time (the invoke resolves only
 * when the turn ENDS), so its matching user prelude establishes it.
 */
function judgeStreamFrame(
  event: ChatStreamEvent,
  activeStreamId: { current: number | null },
  maxStreamId: { current: number },
): boolean {
  const streamId = typeof event.streamId === "number" ? event.streamId : null;
  if (streamId === null) return false;
  if (activeStreamId.current === null) {
    // Between turns: adopt this frame's streamId ONLY if it is newer than any id we have already seen. A lower/equal id is a
    // straggler from a finished turn and is dropped (never adopted as the "new" turn).
    if (!isNewerChatStream(event, maxStreamId.current)) return false;
    activeStreamId.current = streamId;
    maxStreamId.current = streamId;
    return true;
  }
  // A frame from a superseded turn (aborted / replaced) is dropped.
  return streamId === activeStreamId.current;
}

function visibleText(text: string): string {
  return text.trim().length > 0 ? text : "";
}

// Drop a trailing still-streaming assistant entry on abort so it doesn't hang with a spinner
// (finalizeStreamingReasoning/Assistant then settle any thought).
function dropPendingStreamingAssistant(entries: ChatEntry[]): ChatEntry[] {
  const last = entries[entries.length - 1];
  if (last && last.kind === "assistant" && last.streaming === true && last.text.length === 0) {
    return entries.slice(0, -1);
  }
  return entries;
}
