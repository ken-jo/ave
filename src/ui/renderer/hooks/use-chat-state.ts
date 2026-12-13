import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../../i18n/runtime.js";
import {
  appendImportedTriggerEntry,
  appendUserEntry,
  applyReasoningDelta,
  applyTranscriptFrame,
  applyUserMessageFrame,
  clearTurnAssistantInterrupted,
  dropOptimisticUserEntry,
  dropPendingLlmStatusAssistant,
  finalizeStreamingAssistant,
  finalizeStreamingReasoning,
  isNewerChatStream,
  isTranscriptFrame,
  markTurnAssistantInterrupted,
  setAssistantError,
  TranscriptBoundaries,
  replaceStreamingAssistantText,
  upsertStreamingAssistant,
  type ChatEntry,
} from "../../../lib/chat-stream-state.js";
import { formatLlmStatusMessage } from "../../../lib/llm-status-message.js";
import { detectFromStream } from "../../../lib/stream-markers.js";
import { debugLog, isDebugStreamEnabled } from "../../../lib/debug-stream.js";
import { isMissingStagedEnvelopeErrorMessage } from "../../../shared/staged-origins.js";
import type { AveApi } from "../types.js";
import { RETRY_STEERING_NOT_RESENT, type ContinueAuthority } from "../../../shared/chat-origin.js";
import { suggestedRepliesStore } from "./use-suggested-replies.js";
import { errorMessage } from "../../../shared/error-message.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";

function isMissingStagedEnvelopeIpcError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isMissingStagedEnvelopeErrorMessage(error.message)) return true;
  // Electron serializes a rejected `ipcRenderer.invoke` handler into this
  // message form. Restrict the unwrap to the two optimistic replay endpoints
  // so an unrelated provider error cannot trigger a history rollback merely by
  // mentioning a fail-closed code.
  const remote = error.message.match(
    /^Error invoking remote method 'ave:chat:(?:edit-resend|retry-effort)': Error: (.+)$/u,
  );
  return remote !== null && isMissingStagedEnvelopeErrorMessage(remote[1]);
}

/**
 * A fail-closed staged-envelope rejection rolls main history back to the
 * snapshot from before its optimistic edit/retry. DLP may already have sent
 * its out-of-band `redact_notice` while that IPC call was pending, though.
 * Keep only newly-arrived system entries so rollback cannot erase that notice
 * while still dropping the optimistic user/streaming entries.
 */
function restoreStagedEnvelopeFailureEntries(previous: ChatEntry[], current: ChatEntry[]): ChatEntry[] {
  const newSystemEntries = current.filter(
    (entry) => entry.kind === "system" && !previous.includes(entry),
  );
  return newSystemEntries.length === 0 ? previous : [...previous, ...newSystemEntries];
}

/**
 * Chat state + stream hook.
 *
 * Owns everything chat-lifecycle: entries, streaming flag, the IPC
 * stream subscription (finalize/tool/error/redact/compact/done), edit state,
 * and edit/retry handlers.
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
) {
  const suggestions = suggestedRepliesStore(api);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [streaming, updateStreaming] = useState(false);
  const streamingRef = useRef(false);
  const isStreaming = useCallback(() => streamingRef.current, []);
  const setStreaming = useCallback((active: boolean) => {
    streamingRef.current = active;
    updateStreaming(active);
  }, []);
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
  const releaseActiveStream = useCallback(() => {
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
  }, []);
  const streamingRequestRef = useRef(0);
  // Final assistant text is canonical at assistant_round(end_turn). Later deltas in the same stream are protocol tail noise,
  // not a new response.
  const finalAssistantRoundClosedRef = useRef(false);

  const [editingEntryIdx, setEditingEntryIdx] = useState<number | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  // Guard against setState after unmount.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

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
            activeStreamIdRef.current === supersededStreamIdRef.current
            && isNewerChatStream(ev, activeStreamIdRef.current)
          ) {
            // A newer stream is speaking: the interrupted one is over whether
            // or not its own closing frame ever arrives. Close it the way its
            // own `done` would have. Ids climb, so only a higher one is the
            // successor — a straggler from an older stream must not take the
            // active slot while the interrupted turn is still armed.
            if (finalAssistantRoundClosedRef.current || (!streamRef.current && !thoughtRef.current)) {
              setEntries(dropPendingLlmStatusAssistant);
            } else {
              const detected = detectFromStream(streamRef.current);
              const finalText = visibleAssistantText(detected.cleanedText);
              const thought = thoughtRef.current;
              setEntries((p) => finalizeStreamingAssistant(
                finalizeStreamingReasoning(p, thought),
                finalText,
                { overrideText: finalText, interrupted: true },
              ));
            }
            streamRef.current = "";
            thoughtRef.current = "";
            finalAssistantRoundClosedRef.current = false;
            retiredStreamIdRef.current = Math.max(
              retiredStreamIdRef.current ?? activeStreamIdRef.current,
              activeStreamIdRef.current,
            );
            suggestions.reset();
            supersededStreamIdRef.current = null;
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
      if (!boundariesRef.current.accept(ev)) return;
      if (ev.type === "user_message") {
        suggestions.reset();
        if (ev.hostSubmitted && streamId !== null && streamId > hostSubmittedStreamIdRef.current) {
          hostSubmittedStreamIdRef.current = streamId;
          setStreaming(true);
        }
        // Turn-input row from the shared timeline. applyUserMessageFrame is the
        // single normalization point: it appends a row for turns an external
        // surface submitted (bridge/Tailnet/loopback), and for the origins this
        // renderer already echoed optimistically it binds the host's row
        // identity onto the bubble it echoed.
        setEntries((p) => applyUserMessageFrame(p, ev));
      } else if (ev.type === "llm_status") {
        if (finalAssistantRoundClosedRef.current) return;
        const message = formatLlmStatusMessage(ev);
        if (!message) return;
        setEntries((p) => {
          const base = p;
          return upsertStreamingAssistant(base, message, "status");
        });
      } else if (ev.type === "text_replaced" && typeof ev.text === "string") {
        if (finalAssistantRoundClosedRef.current) return;
        const text = ev.text;
        streamRef.current = text;
        setEntries((p) => replaceStreamingAssistantText(p, text));
      } else if (ev.type === "text_delta" && ev.text) {
        if (finalAssistantRoundClosedRef.current) {
          if (debugStreamEnabled) {
            debugLog("stream", "text_delta:ignored-after-final-round", {
              textLen: ev.text.length,
            });
          }
          return;
        }
        // The accumulator advances HERE, not inside the updater. React runs an
        // updater at flush time, so a ref mutated in one only catches up when
        // React decides to re-render — and any frame that arrives in the same
        // tick reads it empty. `assistant_round` reading an empty accumulator
        // is exactly how a finished turn ends up with a blank body.
        // `reasoning_delta` below has always done it this way.
        streamRef.current += ev.text;
        const streamedBody = streamRef.current;
        setEntries((p) => upsertStreamingAssistant(p, streamedBody));
      } else if (ev.type === "reasoning_delta" && ev.text) {
        if (finalAssistantRoundClosedRef.current) {
          if (debugStreamEnabled) {
            debugLog("stream", "reasoning_delta:ignored-after-final-round", {
              textLen: ev.text.length,
            });
          }
          return;
        }
        thoughtRef.current += ev.text;
        const thought = thoughtRef.current;
        setEntries((p) => applyReasoningDelta(p, thought));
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
        const endsRound = ev.stopReason === "end_turn" && !ev.hasToolCalls;
        if (finalAssistantRoundClosedRef.current) {
          if (debugStreamEnabled) {
            debugLog("stream", "assistant_round:ignored-after-final-round", {
              evTextLen: ev.text?.length ?? 0,
              evThoughtLen: ev.thought?.length ?? 0,
            });
          }
          return;
        }
        // Both accumulators are read HERE, not inside the updater. The handler
        // clears them a few lines below, and an updater runs at flush time —
        // so when React defers (two frames landing in one tick), the updater
        // reads the ALREADY-CLEARED ref and finalizes the turn with an empty
        // body. Capturing first makes the outcome independent of scheduling.
        const roundThought = ev.thought ?? thoughtRef.current;
        // The committed body consumes the draft, including when explicitly empty.
        const rawText = ev.text ?? "";
        const finalText = visibleAssistantText(detectFromStream(rawText).cleanedText);
        const phase = finalText && endsRound ? "final" : "work";
        setEntries((p) => {
          const base = p;
          const beforeCount = base.length;
          let next = finalizeStreamingReasoning(base, roundThought);
          const afterReasoningCount = next.length;
          next = finalizeStreamingAssistant(next, finalText, {
            phase,
            overrideText: finalText,
            interrupted: false,
            ...(ev.messageId !== undefined ? { messageId: ev.messageId } : {}),
          });
          const afterAssistantCount = next.length;
          if (debugStreamEnabled) {
            debugLog("stream", "assistant_round:finalized", {
              beforeCount,
              afterReasoningCount,
              afterAssistantCount,
              usedThought: roundThought.length,
              rawTextLen: rawText.length,
              cleanedTextLen: finalText.length,
              phase,
              kinds: next.map((e) => e.kind).join(","),
            });
          }
          return next;
        });
        // Reasoning-only rounds can be nudged into another provider request.
        finalAssistantRoundClosedRef.current = endsRound && !ev.continuesForGuidance
          && (finalText.length > 0 || roundThought.trim().length === 0);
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
        setEntries((p) => setAssistantError(p, ev.error || t("useChatState.unknownError"), thought, ev.systemNotice));
        streamRef.current = "";
        thoughtRef.current = "";
        if (streamId === hostSubmittedStreamIdRef.current) setStreaming(false);
        releaseActiveStream();
        failedStreamIdRef.current = streamId;
        finalAssistantRoundClosedRef.current = false;
      } else if (ev.type === "redact_notice") {
        // 발신 turn 콘텐츠(초안 + 텍스트 첨부)의 PII 리댁션을 알리는 시스템 배지.
        const count = (ev as unknown as { count?: number }).count ?? 0;
        const byKind = (ev as unknown as { byKind?: Record<string, number> }).byKind ?? {};
        const kindLabel = Object.entries(byKind)
          .map(([k, v]) => `${k}:${v}`)
          .join(", ");
        setEntries((p) => [
          ...p,
          { kind: "system", text: t("useChatState.piiRedactedText", { count, kindSuffix: kindLabel ? ` (${kindLabel})` : "" }) },
        ]);
      } else if (ev.type === "compact_started") {
        // Pre-turn auto-compact started — show a transient "자동 압축 중..." hint. Cleared when `compact_notice` (completion) arrives.
        setIsCompacting(true);
        // Capture triggerSource so ChatView/App can show distinct banner for force-recover (autoCompact OFF-override) vs normal
        // compact (#916).
        setCompactTriggerSource(ev.triggerSource ?? null);
      } else if (ev.type === "recovery_exhausted") {
        setIsRecoveryExhausted(true);
      } else if (ev.type === "compact_notice") {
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
        if (finalAssistantRoundClosedRef.current) {
          setEntries(dropPendingLlmStatusAssistant);
          if (debugStreamEnabled) {
            debugLog("stream", "done:skip-finalize", {
              reason: "final assistant_round already closed",
            });
          }
          streamRef.current = "";
          thoughtRef.current = "";
        } else if (streamRef.current || thoughtRef.current) {
          const thought = thoughtRef.current;
          const interrupted = ev.interrupted === true || (streamId !== null && streamId === supersededStreamIdRef.current);
          // Strip <title>...</title> and [checkpoint] markers. that may have been streamed as raw deltas before post-turn cleanup.
          const detected = detectFromStream(streamRef.current);
          const finalText = visibleAssistantText(detected.cleanedText);
          if (debugStreamEnabled) {
            debugLog("stream", "done:detect", {
              rawLen: streamRef.current.length,
              cleanedLen: detected.cleanedText.length,
              usedFinalLen: finalText.length,
              newTitle: detected.newTitle,
              checkpointSuggested: detected.checkpointSuggested,
            });
          }
          setEntries((p) => {
            let next = finalizeStreamingReasoning(p, thought);
            next = finalizeStreamingAssistant(
              next,
              finalText,
              { route: ev.route, phase: interrupted ? undefined : "final", overrideText: finalText, interrupted },
            );
            if (debugStreamEnabled) {
              debugLog("stream", "done:finalized", {
                kinds: next.map((e) => e.kind).join(","),
                total: next.length,
              });
            }
            return next;
          });
          streamRef.current = "";
          thoughtRef.current = "";
        } else {
          setEntries(dropPendingLlmStatusAssistant);
          if (debugStreamEnabled) {
            debugLog("stream", "done:skip-finalize", {
              reason: "streamRef and thoughtRef both empty",
            });
          }
        }
        if (streamId === hostSubmittedStreamIdRef.current) setStreaming(false);
        releaseActiveStream();
        finalAssistantRoundClosedRef.current = false;
      }
    };
    const unsub = api.onChatStream(handleStreamEvent);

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
  }, [api, releaseActiveStream, setStreaming, suggestions]);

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
      setEntries((p) => appendImportedTriggerEntry(p, payload));
    },
    [],
  );

  /** Insert staged overlays as imported_trigger with provenance; insertion alone never starts a turn. */
  const insertImportedTriggerEntry = useCallback(
    (input: {
      sessionId: string;
      /** Provenance tag — `plugin:<pluginId>` or `app:<serverId>`. */
      source: string;
      prompt: string;
      summary: string;
    }) => {
      setEntries((p) =>
        appendImportedTriggerEntry(p, {
          sessionId: input.sessionId,
          source: input.source,
          prompt: input.prompt,
          summary: input.summary,
          toolCallCount: 0,
          importedAt: new Date().toISOString(),
        }),
      );
    },
    [],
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

  const beginStreamingRequest = useCallback(() => {
    suggestions.reset();
    const requestId = ++streamingRequestRef.current;
    if (activeStreamIdRef.current === null) finalAssistantRoundClosedRef.current = false;
    if (isDebugStreamEnabled()) {
      debugLog("stream", "BEGIN", {
        requestId,
        currentRef: streamingRequestRef.current,
      });
    }
    setStreaming(true);
    return requestId;
  }, [setStreaming, suggestions]);

  const finishStreamingRequest = useCallback((requestId: number) => {
    const match = streamingRequestRef.current === requestId;
    if (isDebugStreamEnabled()) {
      debugLog("stream", "FINISH", {
        requestId,
        currentRef: streamingRequestRef.current,
        match,
        action: match ? "setStreaming(false)" : "ignored-stale",
      });
    }
    if (match) {
      setStreaming(false);
    }
  }, [setStreaming]);

  /** Only mark the current tail turn interrupted; the abort initiator supplies the live badge and persisted metadata restores
   * it after reload. */
  const markLastAssistantInterrupted = useCallback(() => {
    supersededStreamIdRef.current = activeStreamIdRef.current;
    setEntries(markTurnAssistantInterrupted);
  }, []);
  // The host refused the interrupting send at admission, so the turn it would have cut short is still running untouched.
  const unmarkLastAssistantInterrupted = useCallback(() => {
    supersededStreamIdRef.current = null;
    setEntries(clearTurnAssistantInterrupted);
  }, []);

  const handleEditSave = useCallback(
    async (entryIdx: number, newText: string) => {
      // Captured synchronously inside the save gesture; main runs the replay as the user's turn only with it.
      const userIntent = api.captureUserKeyboardIntent();
      const target = entries[entryIdx];
      const messageId = target?.kind === "user" ? target.messageId : undefined;
      if (messageId === undefined) return;
      setEditBusy(true);
      const prevEntries = entries;
      let failed = false;
      const requestId = beginStreamingRequest();
      try {
        setEntries((p) => [...p.slice(0, entryIdx), { kind: "user", text: newText, createdAt: Date.now() }]);
        streamRef.current = "";
        thoughtRef.current = "";
        releaseActiveStream();
        finalAssistantRoundClosedRef.current = false;
        const res = await api.chatEditResend(messageId, newText, userIntent);
        if (!res?.ok) {
          failed = true;
          setEntries(
            setAssistantError(
              prevEntries,
              t("useChatState.editFailedError", { error: res?.error ?? t("useChatState.unknownError") }),
              thoughtRef.current,
            ),
          );
        }
      } catch (err) {
        failed = true;
        const error = errorMessage(err);
        const stagedEnvelopeFailure = isMissingStagedEnvelopeIpcError(err);
        setEntries((p) =>
          setAssistantError(
            stagedEnvelopeFailure ? restoreStagedEnvelopeFailureEntries(prevEntries, p) : p,
            t("useChatState.errorPrefix", { error }),
            thoughtRef.current,
          ),
        );
      } finally {
        setEditBusy(false);
        finishStreamingRequest(requestId);
        if (!failed) setEditingEntryIdx(null);
      }
    },
    [api, entries, beginStreamingRequest, finishStreamingRequest, releaseActiveStream],
  );

  const handleRetryEffort = useCallback(async () => {
    const userIntent = api.captureUserKeyboardIntent();
    const prevEntries = entries;
    const requestId = beginStreamingRequest();
    setEntries((p) => {
      const next = [...p];
      while (
        next.length > 0 &&
        (next[next.length - 1].kind === "assistant" ||
          next[next.length - 1].kind === "reasoning" ||
          next[next.length - 1].kind === "tool_group")
      ) {
        next.pop();
      }
      return next;
    });
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    finalAssistantRoundClosedRef.current = false;
    try {
      const res = await api.chatRetryEffort({
        enableThinking: true,
      }, userIntent);
      if (res?.ok && res.notice === RETRY_STEERING_NOT_RESENT) {
        setEntries((p) => [...p, { kind: "system", text: t("useChatState.retrySteeringNotResent") }]);
      }
      if (!res?.ok) {
        setEntries(
          setAssistantError(
            prevEntries,
            t("useChatState.retryFailedError", { error: res?.error ?? t("useChatState.unknownError") }),
            thoughtRef.current,
          ),
        );
      }
    } catch (err) {
      const error = errorMessage(err);
      const stagedEnvelopeFailure = isMissingStagedEnvelopeIpcError(err);
      setEntries((p) =>
        setAssistantError(
          stagedEnvelopeFailure ? restoreStagedEnvelopeFailureEntries(prevEntries, p) : p,
          t("useChatState.errorPrefix", { error }),
          thoughtRef.current,
        ),
      );
    } finally {
      finishStreamingRequest(requestId);
    }
  }, [api, entries, beginStreamingRequest, finishStreamingRequest, releaseActiveStream]);

  // Used by handleAsk in App.tsx to reset stream accumulators before chatSend.
  const resetStreamAccumulators = useCallback(() => {
    streamRef.current = "";
    thoughtRef.current = "";
    // A fresh send belongs to the same session, so retain the retired stream high-watermark. Otherwise a late frame from the
    // prior turn can arrive before the new stream and be adopted as its response.
    releaseActiveStream();
    finalAssistantRoundClosedRef.current = false;
  }, [releaseActiveStream]);

  // Used by handleAsk error path to show an error bubble with the current thought.
  const setErrorWithThought = useCallback((message: string) => {
    const thought = thoughtRef.current;
    setEntries((p) => setAssistantError(p, message, thought));
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    finalAssistantRoundClosedRef.current = false;
  }, [releaseActiveStream]);

  const seedRoutineEntries = useCallback((seeded: ChatEntry[]) => {
    finalAssistantRoundClosedRef.current = false;
    // Same class as applyLoadedSession: the transcript on screen is replaced, so the previous conversation's suggestions no
    // longer follow from it.
    suggestions.reset();
    streamRef.current = "";
    thoughtRef.current = "";
    finalAssistantRoundClosedRef.current = false;
    releaseActiveStream();
    setEntries(seeded);
  }, [releaseActiveStream, suggestions]);

  const clearForNewChat = useCallback(() => {
    setEntries([]);
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    finalAssistantRoundClosedRef.current = false;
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
  }, [releaseActiveStream, suggestions]);

  const appendUserMessage = useCallback((content: string, injectHint?: "queue" | "interrupt"): void => {
    suggestions.reset();
    setEntries((p) => appendUserEntry(p, content, injectHint));
  }, [suggestions]);

  const dropUserMessage = useCallback((content: string): void => {
    setEntries((p) => dropOptimisticUserEntry(p, content));
  }, []);

  const appendAssistantStatus = useCallback((content: string): void => {
    setEntries((p) => upsertStreamingAssistant(p, content));
  }, []);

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
    const requestId = beginStreamingRequest();
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    finalAssistantRoundClosedRef.current = false;
    // Resuming an interrupted turn starts a new user row on the host; showing its bubble now keeps the resumed answer in its
    // own turn instead of folding it into the interrupted one.
    const resumeBubble = opts?.userBubble;
    if (resumeBubble) setEntries((p) => appendUserEntry(p, resumeBubble, undefined, true));
    appendAssistantStatus(t("useChatState.continueFromLastUserStatus"));
    try {
      const res = await api.chatContinueLastUser(sessionId, authority);
      if (!res?.ok) {
        if (opts?.userBubble) dropUnannouncedUserBubble(opts.userBubble);
        setErrorWithThought(t("useChatState.continueGenerationFailedError", { error: res?.error ?? t("useChatState.unknownError") }));
        return false;
      }
      return true;
    } catch (err) {
      if (opts?.userBubble) dropUnannouncedUserBubble(opts.userBubble);
      setErrorWithThought(t("useChatState.errorPrefix", { error: errorMessage(err) }));
      return false;
    } finally {
      finishStreamingRequest(requestId);
    }
  }, [api, beginStreamingRequest, finishStreamingRequest, appendAssistantStatus, dropUnannouncedUserBubble, setErrorWithThought, releaseActiveStream]);

  const appendSystemEntry = useCallback((text: string): void => {
    if (text.length === 0) return;
    setEntries((p) => [...p, { kind: "system", text }]);
  }, []);

  const applyLoadedSession = useCallback((loaded: ChatEntry[]) => {
    // Session switch: clear any in-flight compact indicator. If a compact was running in the previous session, its
    // compact_notice may never arrive for this hook instance — the StatusBar hint would stick.
    streamRef.current = "";
    thoughtRef.current = "";
    releaseActiveStream();
    finalAssistantRoundClosedRef.current = false;
    setIsCompacting(false);
    // The loaded session did not produce the pending suggestions; whatever the user was reading before is gone from the
    // transcript.
    suggestions.reset();
    setEntries(loaded);
  }, [releaseActiveStream, suggestions]);

  const applyInitialSession = useCallback((loaded: ChatEntry[]) => {
    finalAssistantRoundClosedRef.current = false;
    setEntries((current) => (current.length === 0 ? loaded : current));
  }, []);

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
    finalAssistantRoundClosedRef.current = false;
    setIsCompacting(false);
    // The rewind drops the assistant turn the suggestions were generated from, so they no longer describe any reply the user
    // can see.
    suggestions.reset();
    setEntries((p) => p.slice(0, entryIndex + 1));
  }, [releaseActiveStream, suggestions]);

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
        if (!res.compacted) setEntries((p) => [...p, { kind: "system", text: res.summary }]);
      } catch (err) {
        setEntries((p) => [...p, { kind: "system", text: t("useChatState.compactError", { error: errorMessage(err) }) }]);
      } finally {
        setIsCompacting(false);
      }
      return true;
    },
    [api],
  );

  /** The stream this chat's running turn adopted, null when it runs none: a frame of another stream is another chat's. */
  const ownStreamId = useCallback(() => activeStreamIdRef.current, []);

  return {
    entries,
    streaming,
    isStreaming,
    ownStreamId,
    setStreaming,
    isCompacting,
    compactTriggerSource,
    isRecoveryExhausted,
    beginStreamingRequest,
    finishStreamingRequest,
    captureHostStreamOwnership,
    markLastAssistantInterrupted,
    unmarkLastAssistantInterrupted,
    editingEntryIdx,
    setEditingEntryIdx,
    editBusy,
    handleEditSave,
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
    truncateToEntry,
    // Trigger import methods.
    addImportedTriggerEntry,
    insertImportedTriggerEntry,
  };
}

function visibleAssistantText(text: string): string {
  // Return the cleaned text as-is, or "" for marker-only / tool-only rounds.
  // Never return a user-visible placeholder — finalizeStreamingAssistant
  // decides whether to preserve or splice the entry based on surrounding
  // context (tool_group / checkpoint siblings), not on placeholder text.
  return text.trim().length > 0 ? text : "";
}
