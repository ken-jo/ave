import {
  applyReasoningDelta,
  upsertStreamingAssistant,
  type ChatEntry,
} from "../../../lib/chat-stream-state.js";

const BATCH_MS = 32;

type DeltaType = "text_delta" | "reasoning_delta";

/**
 * Draws the streamed text of a chat at most once every 32 ms. The refs always hold everything that arrived; only the
 * transcript waits. The owner calls `flush` before it reads or changes the transcript, or `drop` when it discards it.
 */
export function createStreamDeltaBatch(
  textRef: { current: string },
  thoughtRef: { current: string },
  setEntries: (update: (entries: ChatEntry[]) => ChatEntry[]) => void,
) {
  let pending: {
    type: DeltaType;
    timer: ReturnType<typeof setTimeout>;
    createdAt: number;
    lastDeltaAt: number;
  } | undefined;

  const drop = () => {
    clearTimeout(pending?.timer);
    pending = undefined;
  };
  const flush = () => {
    const batch = pending;
    if (!batch) return;
    drop();
    if (batch.type === "reasoning_delta") {
      const thought = thoughtRef.current;
      setEntries((entries) => applyReasoningDelta(entries, thought, batch));
    } else {
      const text = textRef.current;
      if (text) setEntries((entries) => upsertStreamingAssistant(entries, text));
    }
  };

  return {
    drop,
    flush,
    /** Every frame passes here first, so text never lands after a later frame of another kind. */
    flushBefore: (type: string) => {
      if (type !== pending?.type) flush();
    },
    add: (type: DeltaType, delta: string) => {
      // Show the first text of each round immediately and coalesce later appends.
      if (type === "text_delta" && !textRef.current) {
        textRef.current = delta;
        setEntries((entries) => upsertStreamingAssistant(entries, delta));
        return;
      }
      if (type === "text_delta") textRef.current += delta;
      else thoughtRef.current += delta;
      // Reasoning duration follows arrivals, not timer ticks.
      const now = Date.now();
      pending ??= { type, timer: setTimeout(flush, BATCH_MS), createdAt: now, lastDeltaAt: now };
      pending.lastDeltaAt = now;
    },
  };
}
