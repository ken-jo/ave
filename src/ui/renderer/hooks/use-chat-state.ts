import type { TranscriptView } from "../state/transcript-view.js";
import { useEarlierMessages, type HistoryPageOptions } from "./use-earlier-messages.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../../i18n/runtime.js";
import {
  appendImportedTriggerEntry,
  appendUserEntry,
  acceptAssistantRoundFrame,
  applyAssistantStatus,
  commitAssistantRound,
  applyReasoningDelta,
  applyTranscriptFrame,
  applyUserMessageFrame,
  clearTurnAssistantInterrupted,
  dropOptimisticUserEntry,
  isNewerChatStream,
  isTranscriptFrame,
  markAnswerSucceeded,
  markTurnAssistantInterrupted,
  setAssistantError,
  settleAssistantRound,
  TranscriptBoundaries,
  replaceStreamingAssistantText,
  upsertStreamingAssistant,
  type AssistantRoundView,
  type ChatEntry,
  type ChatStreamEvent,
} from "../../../lib/chat-stream-state.js";
import { isTurnStartEntry } from "../utils/classify-turn-entries.js";
import { formatLlmStatusMessage } from "../../../lib/llm-status-message.js";
import { debugLog, isDebugStreamEnabled } from "../../../lib/debug-stream.js";
import { formatIpcError, resolveIpcErrorKey } from "../format-ipc-error.js";
import type { LiveChatHistory } from "../../../shared/chat-history-types.js";
import type { ResumeProgress } from "../../../shared/compact-status.js";
import type { AveApi } from "../types.js";
import { RETRY_STEERING_NOT_RESENT, type ContinueAuthority } from "../../../shared/chat-origin.js";
import { suggestedRepliesStore } from "./use-suggested-replies.js";
import { errorMessage } from "../../../shared/error-message.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";

function formatReplayError(error?: string): string {
  return resolveIpcErrorKey(error) ? formatIpcError(error, undefined) : error ?? t("useChatState.unknownError");
}

function isCancelledReplay(error: unknown): boolean {
  return error instanceof Error && /^(?:Error invoking remote method 'ave:chat:(?:continue-last-user|retry-effort)': Error: )?turn-cancelled-before-start$/u.test(error.message);
}

/**
 * Chat state + stream hook.
 *
 * Owns entries, streaming status, the IPC stream subscription and edit/retry
 * requests. The transcript view owns the edit target, draft and caret.
 *
 * Exposes intent methods (seedRoutineEntries / clearForNewChat / appendUserEntry /
 * applyLoadedSession / truncateToEntry) instead of raw `setEntries` so that
 * App-level orchestration cannot mutate entry shape directly.
 */
export function useChatState(
  api: AveApi,
  /**
   * Where a provider swap mid-turn is announced. The frame is THIS
   * conversation's — preload labels it with the chat group and filters it per
   * tile — so the notice goes to the tile's own queue. A window banner would
   * name the focused tile's swap whichever tile actually swapped.
   */
  onProviderFallback: (message: string) => void,
  initialHistory?: LiveChatHistory,
  historyOptions?: HistoryPageOptions,
) {
  const suggestions = suggestedRepliesStore(api);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [streaming, updateStreaming] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const streamingRef = useRef(false);
  const { entries: visibleEntries, earlierMessages, laterMessages, reset: resetHistoryPage, cancel: cancelHistoryRead,
    afterTurn, returnToLive, takeReplayPrefix } = useEarlierMessages(api, entries, setEntries, initialHistory, {
      hidden: historyOptions?.hidden,
      protected: () => streamingRef.current || editBusy ||
        (typeof historyOptions?.protected === "function" ? historyOptions.protected() : !!historyOptions?.protected),
    });
  // Progress precedes the first model round. Keep it out of entries, exports and replay.
  const [resumeProgress, publishResumeProgress] = useState<ResumeProgress>();
  const resuming = useRef(false);
  const setResumeProgress = useCallback((progress: ResumeProgress | undefined) => {
    // The first response frame clears the notice. Later tokens need no state update.
    if (!progress && !resuming.current) return;
    resuming.current = Boolean(progress);
    publishResumeProgress(progress);
  }, []);
  const isStreaming = useCallback(() => streamingRef.current, []);
  const setStreaming = useCallback((active: boolean) => {
    if (!active) setResumeProgress(undefined);
    if (active) cancelHistoryRead();
    else if (streamingRef.current) void afterTurn();
    streamingRef.current = active;
    updateStreaming(active);
  }, [cancelHistoryRead, afterTurn, setResumeProgress]);
  /** True while a pre-turn auto-compact is running. */
  const [isCompacting, setIsCompacting] = useState(false);
  /** Retain compact triggerSource until notice/done so force-recover overrides can be labeled. */
  const [compactTriggerSource, setCompactTriggerSource] = useState<"estimate" | "context-tokens" | "manual" | "force-recover" | "rate-limit" | "image-count" | null>(null);
  /** True once recovery_exhausted fires — compact cannot reduce context (#917). Cleared on clearForNewChat. */
  const [isRecoveryExhausted, setIsRecoveryExhausted] = useState(false);
  const streamRef = useRef("");
  const thoughtRef = useRef("");
  const activeStreamIdRef = useRef<number | null>(null);
  // Keep the latest admitted host stream even after its terminal frame so an older invoke cannot settle it.
  const hostSubmittedStreamIdRef = useRef(-1);
  const boundariesRef = useRef(new TranscriptBoundaries());
  // The stream an interrupt send marked as cut short. Its closing frame may never come (the turn can reject instead of
  // settling), so the first frame of a newer stream closes it here and takes its place.
  const supersededStreamIdRef = useRef<number | null>(null);
  // Stream IDs climb across transcript replacements. A closed stream can only send late tool results for its old cards.
  const retiredStreamIdRef = useRef<number | null>(null);
  const failedStreamIdRef = useRef<number | null>(null);
  const pendingDelta = useRef<{
    type: "text_delta" | "reasoning_delta";
    timer: ReturnType<typeof setTimeout>;
    createdAt: number;
    lastDeltaAt: number;
  } | undefined>(undefined);
  // A replay owns the stream through its terminal frame, even when the invoke has already returned.
  const activeReplay = useRef<{
    streamId: number;
    requestId: number;
    state: "pending" | "accepted";
    notices: ChatEntry[];
  } | null>(null);
  const releaseActiveStream = useCallback(() => {
    setResumeProgress(undefined);
    activeReplay.current = null;
    clearTimeout(pendingDelta.current?.timer);
    pendingDelta.current = undefined;
    failedStreamIdRef.current = null;
    if (activeStreamIdRef.current !== null) {
      retiredStreamIdRef.current = Math.max(
        retiredStreamIdRef.current ?? activeStreamIdRef.current,
        activeStreamIdRef.current,
      );
    }
    activeStreamIdRef.current = null;
    boundariesRef.current.clear();
    supersededStreamIdRef.current = null;
  }, [setResumeProgress]);
  const streamingRequestRef = useRef(0);
  const assistantRoundRef = useRef<AssistantRoundView | null>(null);

  const pendingEdit = useRef<number | null>(null);
  const retireEdit = useCallback(() => {
    if (pendingEdit.current === null) return;
    if (streamingRequestRef.current === pendingEdit.current) setStreaming(false);
    pendingEdit.current = null;
    setEditBusy(false);
  }, [setStreaming]);


  // Guard against setState after unmount.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearTimeout(pendingDelta.current?.timer);
      pendingDelta.current = undefined;
    };
  }, []);

  const flushStreamingText = useCallback(() => {
    const batch = pendingDelta.current;
    if (!batch) return;
    clearTimeout(batch.timer);
    pendingDelta.current = undefined;
    if (batch.type === "reasoning_delta") {
      const thought = thoughtRef.current;
      setEntries((entries) => applyReasoningDelta(entries, thought, batch));
    } else {
      const text = streamRef.current;
      if (text) setEntries((entries) => upsertStreamingAssistant(entries, text));
    }
  }, []);

  const streamEventRef = useRef<((event: ChatStreamEvent) => void) | null>(null);
  // Stream subscription absorbed from App.tsx.
  useEffect(() => {
    const handleStreamEvent = (ev: Parameters<Parameters<typeof api.onChatStream>[0]>[0]) => {
      if (!aliveRef.current) return;
      const debugStreamEnabled = isDebugStreamEnabled();
      // `process` is not defined in the renderer (browser context — esbuild
      // bundles with --platform=browser and no `define:process.env.*`). Read
      // the flag through debug-stream.ts so the preload bridge / renderer-safe
      // fallbacks decide whether diagnostics are enabled.
      if (debugStreamEnabled) {
        debugLog("stream", "ev", {
          type: ev.type,
          streamId: ev.streamId ?? null,
          textLen: typeof ev.text === "string" ? ev.text.length : null,
          thoughtLen: typeof ev.thought === "string" ? ev.thought.length : null,
          stopReason: (ev as { stopReason?: string }).stopReason,
          hasToolCalls: (ev as { hasToolCalls?: boolean }).hasToolCalls,
          groupId: (ev as { groupId?: string }).groupId,
          toolUseId: (ev as { toolUseId?: string }).toolUseId,
          accStream: streamRef.current.length,
          accThought: thoughtRef.current.length,
        });
      }
      const streamId = typeof ev.streamId === "number" ? ev.streamId : null;
      // Suggestions are post-terminal frames. They cannot adopt or reopen a transcript stream.
      if (ev.type === "suggested_replies") {
        if (streamId !== null) suggestions.publish(streamId, "reply" in ev ? ev.reply : undefined);
        return;
      }
      if (ev.type === "guidance_dropped") {
        // Engine cleanup can settle guidance after the stream reported an error.
        if (streamId === null || streamId === (activeStreamIdRef.current ?? failedStreamIdRef.current)) {
          flushStreamingText();
          setEntries((p) => applyTranscriptFrame(p, ev));
        }
        return;
      }
      if (ev.type === "guidance_injected" && streamId !== null && streamId !== activeStreamIdRef.current) return;
      if (ev.type === "permission_mode_changed" && ev.mode) {
        window.dispatchEvent(new CustomEvent(PERMISSIONS.modeChanged, { detail: { mode: ev.mode } }));
        return;
      }
      if (streamId !== null) {
        // A retired stream's tool results still close their cards; nothing else it says is taken up again.
        const retiredToolEnd = retiredStreamIdRef.current !== null
          && streamId <= retiredStreamIdRef.current
          && ev.type === "tool_end";
        if (activeStreamIdRef.current === null) {
          if (retiredStreamIdRef.current !== null && streamId <= retiredStreamIdRef.current) {
            if (!retiredToolEnd) return;
          } else {
            suggestions.reset();
            failedStreamIdRef.current = null;
            activeStreamIdRef.current = streamId;
            if (debugStreamEnabled) debugLog("stream", "activeStreamId:adopt", { streamId });
          }
        } else if (activeStreamIdRef.current !== streamId) {
          if (
            (ev.replayState === "pending" || activeStreamIdRef.current === supersededStreamIdRef.current)
            && isNewerChatStream(ev, activeStreamIdRef.current)
          ) {
            // A replay owns the exclusive turn lease. A delayed close from the previous host
            // turn cannot take its slot or settle its answer.
            flushStreamingText();
            const text = streamRef.current;
            const thought = thoughtRef.current;
            setEntries((p) => settleAssistantRound(p, text, thought, { type: "done", interrupted: true }));
            streamRef.current = "";
            thoughtRef.current = "";
            assistantRoundRef.current = null;
            retiredStreamIdRef.current = Math.max(
              retiredStreamIdRef.current ?? activeStreamIdRef.current,
              activeStreamIdRef.current,
            );
            suggestions.reset();
            supersededStreamIdRef.current = null;
            setResumeProgress(undefined);
            activeStreamIdRef.current = streamId;
            if (debugStreamEnabled) debugLog("stream", "activeStreamId:supersede", { streamId });
          } else if (!retiredToolEnd) {
            if (debugStreamEnabled) {
              debugLog("stream", "ev:rejected-stale-streamId", {
                evStreamId: streamId,
                active: activeStreamIdRef.current,
                evType: ev.type,
              });
            }
            return;
          }
        }
      }
      if (pendingDelta.current && ev.type !== pendingDelta.current.type) flushStreamingText();
      if (!acceptAssistantRoundFrame(ev, assistantRoundRef, boundariesRef.current, setEntries, thoughtRef.current)) return;
      if (ev.type === "resume_progress") {
        if (ev.stage && (streamId === null || streamId !== supersededStreamIdRef.current)) {
          setResumeProgress({
            stage: ev.stage,
            ...(ev.current !== undefined && { current: ev.current }),
            ...(ev.total !== undefined && { total: ev.total }),
          });
        }
        return;
      }
      if (resuming.current && (ev.type === "llm_status" || ev.type === "text_replaced" || ev.type === "text_delta"
        || ev.type === "reasoning_delta" || ev.type === "assistant_round" || ev.type === "tool_start"
        || ev.type === "compact_failed" || ev.type === "compact_started")) setResumeProgress(undefined);
      if (ev.replayState === "pending" && streamId !== null) {
        activeReplay.current = { streamId, requestId: streamingRequestRef.current, state: "pending", notices: [] };
        setStreaming(true);
        streamRef.current = "";
        thoughtRef.current = "";
        assistantRoundRef.current = null;
        return;
      }
      const replay = activeReplay.current;
      if (replay && replay.streamId === streamId && (ev.replayState === "refused" || ev.type === "done" || ev.type === "error")) {
        if (replay.requestId === streamingRequestRef.current) setStreaming(false);
        activeReplay.current = null;
      }
      if (ev.type === "user_message") {
        suggestions.reset();
        if (ev.hostSubmitted && streamId !== null && streamId > hostSubmittedStreamIdRef.current) {
          hostSubmittedStreamIdRef.current = streamId;
          setStreaming(true);
        }
        if (ev.replayState === "accepted") {
          if (replay?.state !== "pending" || replay.streamId !== streamId) return;
          replay.state = "accepted";
          const prefix = takeReplayPrefix(ev.replacesMessageId);
          setEntries((current) => {
            const base = prefix && current[0]?.kind === "session_resume" ? [current[0], ...prefix] : prefix ?? current;
            const replaced = applyUserMessageFrame(base, ev);
            return replaced === base ? current : [...replaced, ...replay.notices];
          });
        } else {
          returnToLive();
          setEntries((current) => applyUserMessageFrame(current, ev));
        }
      } else if (ev.type === "llm_status") {
        const message = formatLlmStatusMessage(ev);
        if (!message) return;
        const round = assistantRoundRef.current;
        setEntries((p) => applyAssistantStatus(p, message, round));
      } else if (ev.type === "text_replaced" && typeof ev.text === "string") {
        const text = ev.text;
        streamRef.current = text;
        setEntries((p) => replaceStreamingAssistantText(p, text));
      } else if ((ev.type === "text_delta" || ev.type === "reasoning_delta") && ev.text) {
        // Show the first text of each round immediately. Coalesce later appends as before.
        if (ev.type === "text_delta" && !streamRef.current) {
          const text = ev.text;
          streamRef.current = text;
          setEntries((entries) => upsertStreamingAssistant(entries, text));
          return;
        }
        if (ev.type === "text_delta") streamRef.current += ev.text;
        else thoughtRef.current += ev.text;
        // Reasoning duration follows arrivals, not timer ticks.
        const now = Date.now();
        pendingDelta.current ??= { type: ev.type, timer: setTimeout(flushStreamingText, 32), createdAt: now, lastDeltaAt: now };
        pendingDelta.current.lastDeltaAt = now;
      } else if (ev.type === "assistant_round") {
        if (debugStreamEnabled) {
          debugLog("stream", "assistant_round:enter", {
            evTextLen: ev.text?.length ?? 0,
            evThoughtLen: ev.thought?.length ?? 0,
            evTextEmpty: ev.text === "",
            evThoughtEmpty: ev.thought === "",
            accStream: streamRef.current.length,
            accThought: thoughtRef.current.length,
            stopReason: ev.stopReason,
          });
        }
        const thought = thoughtRef.current;
        setEntries((p) => commitAssistantRound(p, ev, thought));
        streamRef.current = "";
        thoughtRef.current = "";
      } else if (ev.type === "compact_failed") {
        setIsCompacting(false);
        setCompactTriggerSource(null);
        setEntries((p) => [...p, { kind: "system", text: t("useChatState.autoCompactFailed") }]);
      } else if (ev.type === "error") {
        // LLM compact may have started but thrown — clear the indicator so the StatusBar item doesn't stick when compact_notice
        // never arrives.
        setIsCompacting(false);
        setCompactTriggerSource(null);
        const thought = thoughtRef.current;
        const text = streamRef.current;
        setEntries((p) => settleAssistantRound(p, text, thought, {
          type: "error", message: ev.error || t("useChatState.unknownError"), systemNotice: ev.systemNotice, failureCategory: ev.failureCategory,
        }));
        streamRef.current = "";
        thoughtRef.current = "";
        if (streamId === hostSubmittedStreamIdRef.current) setStreaming(false);
        releaseActiveStream();
        failedStreamIdRef.current = streamId;
        assistantRoundRef.current = null;
      } else if (ev.type === "redact_notice") {
        // 발신 turn 콘텐츠(초안 + 텍스트 첨부)의 PII 리댁션을 알리는 시스템 배지.
        const count = (ev as unknown as { count?: number }).count ?? 0;
        const byKind = (ev as unknown as { byKind?: Record<string, number> }).byKind ?? {};
        const kindLabel = Object.entries(byKind)
          .map(([k, v]) => `${k}:${v}`)
          .join(", ");
        const notice: ChatEntry = { kind: "system", text: t("useChatState.piiRedactedText", { count, kindSuffix: kindLabel ? ` (${kindLabel})` : "" }) };
        if (activeReplay.current?.state === "pending") activeReplay.current.notices.push(notice);
        setEntries((p) => [...p, notice]);
      } else if (ev.type === "compact_started") {
        // Pre-turn auto-compact started — show a transient "자동 압축 중..." hint. Cleared when `compact_notice` (completion) arrives.
        setIsCompacting(true);
        // Capture triggerSource so ChatView/App can show distinct banner for force-recover (autoCompact OFF-override) vs normal
        // compact (#916).
        setCompactTriggerSource(ev.triggerSource ?? null);
      } else if (ev.type === "recovery_exhausted") {
        setIsRecoveryExhausted(true);
      } else if (ev.type === "compact_notice") {
        // A large file's cursor can survive as a reference to its archived original.
        // Recheck availability at turn completion without losing the reader's position.
        cancelHistoryRead();
        // Compact completed — clear the in-progress indicator. The checkpoint divider itself is the shared transcript reducer's.
        setIsCompacting(false);
        setCompactTriggerSource(null);
        setEntries((p) => applyTranscriptFrame(p, ev));
      } else if (isTranscriptFrame(ev)) {
        setEntries((p) => applyTranscriptFrame(p, ev));
      } else if (ev.type === "done") {
        if (streamId !== null && !ev.interrupted && !ev.projectWorkRevoked
          && ev.route !== "command" && streamId !== supersededStreamIdRef.current) {
          suggestions.complete(streamId);
        }
        // Defensive clear — if compact started but compact_notice never arrived (engine error path swallowed the throw), this
        // prevents the indicator from sticking forever.
        setIsCompacting(false);
        setCompactTriggerSource(null);
        if (debugStreamEnabled) {
          debugLog("stream", "done:enter", {
            accStream: streamRef.current.length,
            accThought: thoughtRef.current.length,
            route: ev.route,
          });
        }
        const text = streamRef.current;
        const thought = thoughtRef.current;
        const interrupted = ev.interrupted === true || (streamId !== null && streamId === supersededStreamIdRef.current);
        setEntries((p) => settleAssistantRound(p, text, thought, { type: "done", route: ev.route, interrupted }));
        streamRef.current = "";
        thoughtRef.current = "";
        const answer = ev.answerSucceeded;
        if (answer) setEntries((entries) => markAnswerSucceeded(entries, answer.messageId));
        if (streamId === hostSubmittedStreamIdRef.current) setStreaming(false);
        releaseActiveStream();
        assistantRoundRef.current = null;
      }
    };
    const unsub = api.onChatStream(handleStreamEvent);
    streamEventRef.current = handleStreamEvent;

    // Expose synthetic stream injection only under runtime AVE_DEV; bundled NODE_ENV-derived __aveDevMode cannot represent
    // launch-time intent.
    const w = window as unknown as {
      ave?: { env?: { isDev?: boolean } };
      __aveChatStream?: { _emit: typeof handleStreamEvent };
    };
    if (w.ave?.env?.isDev === true) {
      w.__aveChatStream = { _emit: handleStreamEvent };
    }

    return () => {
      unsub();
      suggestions.reset();
      if (w.__aveChatStream && w.__aveChatStream._emit === handleStreamEvent) {
        delete w.__aveChatStream;
      }
    };
  }, [flushStreamingText, api, cancelHistoryRead, releaseActiveStream, setStreaming, setResumeProgress, suggestions, returnToLive, takeReplayPrefix]);

  // Imperative method exposed to App.tsx — App owns the trigger-import
  // listener (it has access to handleAsk for the auto-fired chat
  // follow-up). use-chat-state just provides the entry-mutation
  // primitive; orchestration stays at App level.
  const addImportedTriggerEntry = useCallback(
    (payload: {
      sessionId: string;
      source: string;
      prompt: string;
      summary: string;
      toolCallCount: number;
      importedAt: string;
    }) => {
      flushStreamingText();
      setEntries((p) => appendImportedTriggerEntry(p, payload));
    },
    [flushStreamingText],
  );

  // Provider fallback — announced when the LLM provider auto-switches.
  useEffect(() => api.onChatFallback(({ from, to }) => {
    if (!aliveRef.current) return;
    onProviderFallback(t("useChatState.fallbackToast", { from, to }));
  }), [api, onProviderFallback]);

  const captureHostStreamOwnership = useCallback(() => {
    const streamId = hostSubmittedStreamIdRef.current;
    return () => hostSubmittedStreamIdRef.current === streamId;
  }, []);

  const beginStreamingRequest = useCallback((preserveHistory = false) => {
    if (!preserveHistory) returnToLive();
    suggestions.reset();
    const requestId = ++streamingRequestRef.current;
    if (activeStreamIdRef.current === null) assistantRoundRef.current = null;
    if (isDebugStreamEnabled()) {
      debugLog("stream", "BEGIN", {
        requestId,
        currentRef: streamingRequestRef.current,
      });
    }
    setStreaming(true);
    return requestId;
  }, [setStreaming, suggestions, returnToLive]);

  const finishStreamingRequest = useCallback((requestId: number) => {
    const match = streamingRequestRef.current === requestId && activeReplay.current === null;
    if (isDebugStreamEnabled()) {
      debugLog("stream", "FINISH", {
        requestId,
        currentRef: streamingRequestRef.current,
        match,
        action: match ? "setStreaming(false)" : "ignored-stale",
      });
    }
    if (match) setStreaming(false);
  }, [setStreaming]);

  /** Only mark the current tail turn interrupted; the abort initiator supplies the live badge and persisted metadata restores
   * it after reload. */
  const markLastAssistantInterrupted = useCallback(() => {
    setResumeProgress(undefined);
    flushStreamingText();
    supersededStreamIdRef.current = activeStreamIdRef.current;
    setEntries(markTurnAssistantInterrupted);
  }, [flushStreamingText, setResumeProgress]);
  // The host refused the interrupting send at admission, so the turn it would have cut short is still running untouched.
  const unmarkLastAssistantInterrupted = useCallback(() => {
    supersededStreamIdRef.current = null;
    setEntries(clearTurnAssistantInterrupted);
  }, []);

  const handleEditSave = useCallback(
    async (entryIdx: number, newText: string, view: TranscriptView) => {
      const draft = view.editing;
      const messageId = view.editMessageId(visibleEntries, entryIdx, newText);
      if (messageId === undefined || pendingEdit.current !== null) return;
      // Captured synchronously inside the save gesture; main runs the replay as the user's turn only with it.
      const userIntent = api.captureUserKeyboardIntent();
      setEditBusy(true);
      const prevEntries = entries;
      let failed = false;
      const requestId = beginStreamingRequest(true);
      pendingEdit.current = requestId;
      const current = () => view.active && pendingEdit.current === requestId;
      try {
        streamRef.current = "";
        thoughtRef.current = "";
        releaseActiveStream();
        assistantRoundRef.current = null;
        const res = await api.chatEditResend(messageId, newText, userIntent);
        if (!current()) return;
        if (!res?.ok) {
          failed = true;
          setEntries(
            setAssistantError(
              prevEntries,
              t("useChatState.editFailedError", { error: formatReplayError(res?.error) }),
              thoughtRef.current,
            ),
          );
        }
      } catch (err) {
        if (!current()) return;
        failed = true;
        const error = errorMessage(err);
        setEntries((p) => setAssistantError(p, t("useChatState.errorPrefix", { error }), thoughtRef.current));
      } finally {
        if (current()) {
          pendingEdit.current = null;
          setEditBusy(false);
          finishStreamingRequest(requestId);
          if (!failed && view.editing === draft) view.edit();
        }
      }
    },
    [api, entries, visibleEntries, beginStreamingRequest, finishStreamingRequest, releaseActiveStream],
  );

  const handleRetryEffort = useCallback(async () => {
    const userIntent = api.captureUserKeyboardIntent();
    flushStreamingText();
    const prevEntries = entries;
    const requestId = beginStreamingRequest();
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    assistantRoundRef.current = null;
    try {
      const res = await api.chatRetryEffort({
        enableThinking: true,
      }, userIntent);
      if (res?.ok && res.notice === RETRY_STEERING_NOT_RESENT) {
        flushStreamingText();
        const notice: ChatEntry = { kind: "system", text: t("useChatState.retrySteeringNotResent") };
        if (activeReplay.current?.state === "pending") activeReplay.current.notices.push(notice);
        setEntries((p) => [...p, notice]);
      }
      if (!res?.ok) {
        setEntries(
          setAssistantError(
            prevEntries,
            t("useChatState.retryFailedError", { error: formatReplayError(res?.error) }),
            thoughtRef.current,
          ),
        );
      }
    } catch (err) {
      if (isCancelledReplay(err)) return;
      const error = errorMessage(err);
      setEntries((p) => setAssistantError(p, t("useChatState.errorPrefix", { error }), thoughtRef.current));
    } finally {
      finishStreamingRequest(requestId);
    }
  }, [api, entries, beginStreamingRequest, finishStreamingRequest, flushStreamingText, releaseActiveStream]);

  // Used by handleAsk in App.tsx to reset stream accumulators before chatSend.
  const resetStreamAccumulators = useCallback(() => {
    streamRef.current = "";
    thoughtRef.current = "";
    // A fresh send belongs to the same session, so retain the retired stream high-watermark. Otherwise a late frame from the
    // prior turn can arrive before the new stream and be adopted as its response.
    releaseActiveStream();
    assistantRoundRef.current = null;
  }, [releaseActiveStream]);

  // Used by handleAsk error path to show an error bubble with the current thought.
  const setErrorWithThought = useCallback((message: string) => {
    flushStreamingText();
    const thought = thoughtRef.current;
    const text = streamRef.current;
    setEntries((p) => settleAssistantRound(p, text, thought, { type: "error", message }));
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    assistantRoundRef.current = null;
  }, [flushStreamingText, releaseActiveStream]);

  const seedRoutineEntries = useCallback((seeded: ChatEntry[]) => {
    resetHistoryPage("");
    retireEdit();
    assistantRoundRef.current = null;
    // Same class as applyLoadedSession: the transcript on screen is replaced, so the previous conversation's suggestions no
    // longer follow from it.
    suggestions.reset();
    streamRef.current = "";
    thoughtRef.current = "";
    assistantRoundRef.current = null;
    releaseActiveStream();
    setEntries(seeded);
  }, [releaseActiveStream, resetHistoryPage, retireEdit, suggestions]);

  const clearForNewChat = useCallback(() => {
    resetHistoryPage("");
    retireEdit();
    setEntries([]);
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    assistantRoundRef.current = null;
    // The prior conversation's suggested replies are stale for the same reason
    // its compact indicator is: they describe a turn the user has left behind.
    // They are also load-bearing for layout — a leftover snapshot keeps the
    // brand-new, empty conversation reading as "suggestions on screen", which
    // holds the composer docked at the bottom instead of centering it.
    suggestions.reset();
    // New chat: any prior session's in-flight compact indicator is stale.
    setIsCompacting(false);
    setCompactTriggerSource(null);
    setIsRecoveryExhausted(false);
  }, [releaseActiveStream, resetHistoryPage, retireEdit, suggestions]);

  const appendUserMessage = useCallback((content: string, injectHint?: "queue" | "interrupt"): void => {
    flushStreamingText();
    suggestions.reset();
    setEntries((p) => appendUserEntry(p, content, injectHint));
  }, [flushStreamingText, suggestions]);

  const dropUserMessage = useCallback((content: string): void => {
    setEntries((p) => dropOptimisticUserEntry(p, content));
  }, []);

  const appendAssistantStatus = useCallback((content: string): void => {
    flushStreamingText();
    setEntries((p) => upsertStreamingAssistant(p, content));
  }, [flushStreamingText]);

  // A Continue whose turn the host refused never got a user row; its bubble (still awaiting the host's id) must not stay on
  // screen as if it had.
  const dropUnannouncedUserBubble = useCallback((text: string): void => {
    setEntries((p) => {
      for (let i = p.length - 1; i >= 0; i -= 1) {
        const entry = p[i];
        if (entry.kind !== "user") continue;
        if (entry.text !== text || entry.awaitingHostId !== true) return p;
        return [...p.slice(0, i), ...p.slice(i + 1)];
      }
      return p;
    });
  }, []);

  // A branch's auto-continue passes the grant its click left; any other continue captures its click's gesture here. Resolves true
  // only when the host admitted and ran the continue.
  const handleContinueFromLastUser = useCallback(async (sessionId: string, opts?: { userBubble?: string; authority?: ContinueAuthority }): Promise<boolean> => {
    const authority = opts?.authority ?? api.captureUserKeyboardIntent();
    flushStreamingText();
    const requestId = beginStreamingRequest();
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    assistantRoundRef.current = null;
    // Resuming an interrupted turn starts a new user row on the host; showing its bubble now keeps the resumed answer in its
    // own turn instead of folding it into the interrupted one.
    const resumeBubble = opts?.userBubble;
    if (resumeBubble) setEntries((p) => appendUserEntry(p, resumeBubble, undefined, true));
    const status: ChatEntry = { kind: "assistant", text: t("useChatState.continueFromLastUserStatus"), streaming: true };
    setEntries((current) => [...current, status]);
    try {
      const res = await api.chatContinueLastUser(sessionId, authority);
      if (!res?.ok) {
        if (opts?.userBubble) dropUnannouncedUserBubble(opts.userBubble);
        setErrorWithThought(t("useChatState.continueGenerationFailedError", { error: formatReplayError(res?.error) }));
        return false;
      }
      return true;
    } catch (err) {
      if (opts?.userBubble) dropUnannouncedUserBubble(opts.userBubble);
      if (isCancelledReplay(err)) {
        setEntries((current) => current.filter(entry => entry !== status));
        return false;
      }
      setErrorWithThought(t("useChatState.errorPrefix", { error: errorMessage(err) }));
      return false;
    } finally {
      finishStreamingRequest(requestId);
    }
  }, [api, beginStreamingRequest, finishStreamingRequest, dropUnannouncedUserBubble, flushStreamingText, setErrorWithThought, releaseActiveStream]);

  const appendSystemEntry = useCallback((text: string): void => {
    if (text.length === 0) return;
    flushStreamingText();
    setEntries((p) => [...p, { kind: "system", text }]);
  }, [flushStreamingText]);

  const applyLoadedSession = useCallback((loaded: ChatEntry[]) => {
    retireEdit();
    // Session switch: clear any in-flight compact indicator. If a compact was running in the previous session, its
    // compact_notice may never arrive for this hook instance — the StatusBar hint would stick.
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    assistantRoundRef.current = null;
    setIsCompacting(false);
    // The loaded session did not produce the pending suggestions; whatever the user was reading before is gone from the
    // transcript.
    suggestions.reset();
    setEntries(loaded);
  }, [releaseActiveStream, retireEdit, suggestions]);

  const applyInitialSession = useCallback((loaded: ChatEntry[], replay?: LiveChatHistory["replay"], live?: LiveChatHistory["live"]) => {
    if (live) {
      // The answer was running before this tile showed it. What arrived meanwhile is among these frames too.
      releaseActiveStream();
      retiredStreamIdRef.current = null;
      streamRef.current = "";
      thoughtRef.current = "";
      assistantRoundRef.current = null;
      hostSubmittedStreamIdRef.current = live.streamId;
      setStreaming(true);
      setEntries(loaded);
      for (const frame of live.frames) streamEventRef.current?.(frame as ChatStreamEvent);
      return;
    }
    // A live frame may have arrived while history was in flight. Never reopen a closed stream or rewind an accepted one.
    if (replay && !activeReplay.current && replay.streamId > (retiredStreamIdRef.current ?? -1)
      && (activeStreamIdRef.current === null || activeStreamIdRef.current === replay.streamId)) {
      activeStreamIdRef.current = replay.streamId;
      activeReplay.current = { ...replay, requestId: streamingRequestRef.current, notices: [] };
      setStreaming(true);
    }
    assistantRoundRef.current = null;
    setEntries((current) => {
      // Rows without the message that began them are the end of a turn that the history already holds. Only notices are in no history.
      if (loaded.length === 0 || current.some(isTurnStartEntry)) return current;
      return [...loaded, ...current.filter(({ kind }) => kind === "system")];
    });
  }, [setStreaming, releaseActiveStream]);

  const truncateToEntry = useCallback((entryIndex: number) => {
    // Edit/retry rewind drops history forward of `entryIndex`. If a pre-turn
    // compact was mid-flight, its `compact_notice` will land in a different
    // streaming context (or never arrive for this hook instance), so clear
    // the indicator here too — same class as applyLoadedSession / clearForNewChat.
    streamRef.current = "";
    thoughtRef.current = "";
    // This rewinds the current session rather than replacing it. Stream ids remain monotonic on its IPC channel, so retain the
    // retired high-watermark and reject any old frame that arrives after the rewind.
    releaseActiveStream();
    assistantRoundRef.current = null;
    setIsCompacting(false);
    // The rewind drops the assistant turn the suggestions were generated from, so they no longer describe any reply the user
    // can see.
    suggestions.reset();
    resetHistoryPage("");
    setEntries(visibleEntries.slice(0, entryIndex + 1));
  }, [releaseActiveStream, suggestions, resetHistoryPage, visibleEntries]);

  /** Intercept /compact and leave successful history rendering to compact_notice. */
  const handleCompactCommand = useCallback(
    async (input: string): Promise<boolean> => {
      const command = input.trimStart();
      if (!/^\/compact(?:\s|$)/.test(command)) return false;
      // `/compact <focus>`: the rest of the line tells the summarizer what to keep.
      const focus = command.slice("/compact".length).trim();
      try {
        const res = await api.chatCompact(focus.length > 0 ? focus : undefined);
        // Successful compaction already arrives as a checkpoint and summary through compact_notice.
        if (!res.compacted) {
          flushStreamingText();
          setEntries((p) => [...p, { kind: "system", text: res.summary }]);
        }
      } catch (err) {
        flushStreamingText();
        setEntries((p) => [...p, { kind: "system", text: t("useChatState.compactError", { error: errorMessage(err) }) }]);
      } finally {
        setIsCompacting(false);
      }
      return true;
    },
    [api, flushStreamingText],
  );

  /** The stream this chat's running turn adopted, null when it runs none: a frame of another stream is another chat's. */
  const ownStreamId = useCallback(() => activeStreamIdRef.current, []);

  return {
    entries: visibleEntries,
    streaming,
    resumeProgress,
    isStreaming,
    ownStreamId,
    setStreaming,
    isCompacting,
    compactTriggerSource,
    isRecoveryExhausted,
    beginStreamingRequest,
    finishStreamingRequest,
    captureHostStreamOwnership,
    flushStreamingText,
    markLastAssistantInterrupted,
    unmarkLastAssistantInterrupted,
    editBusy,
    handleEditSave,
    retireEdit,
    handleRetryEffort,
    handleContinueFromLastUser,
    resetStreamAccumulators,
    setErrorWithThought,
    handleCompactCommand,
    // intent methods
    seedRoutineEntries,
    clearForNewChat,
    appendUserEntry: appendUserMessage,
    dropUserEntry: dropUserMessage,
    appendAssistantStatus,
    appendSystemEntry,
    applyInitialSession,
    applyLoadedSession,
    earlierMessages,
    laterMessages,
    resetHistoryPage,
    cancelHistoryRead,
    truncateToEntry,
    // Trigger import methods.
    addImportedTriggerEntry,
  };
}
