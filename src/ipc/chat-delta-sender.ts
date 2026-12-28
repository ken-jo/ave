type Frame = Record<string, unknown>;
const MAX_DELTA_CHARS = 64 * 1024;

/**
 * Only the renderer's copy of adjacent deltas can be joined. The protocol, journal
 * and live history still receive every event. Deliver the first chunk immediately;
 * the rest can share one IPC send when already queued in the same microtask turn.
 */
export function createChatDeltaSender<T>(deliver: (group: T, channel: string, frame: Frame) => void) {
  let burst: { group: T; channel: string; first: Frame; tail: string } | undefined;
  const flush = () => {
    const current = burst;
    burst = undefined;
    if (current?.tail) deliver(current.group, current.channel, { ...current.first, text: current.tail });
  };
  const send = (group: T, channel: string, frame: Frame, moreQueued: boolean) => {
    if (!burst && !moreQueued) {
      deliver(group, channel, frame);
      return;
    }
    if ((frame.type !== "text_delta" && frame.type !== "reasoning_delta") ||
        typeof frame.streamId !== "number" || typeof frame.text !== "string" || !frame.text ||
        Object.keys(frame).some(k => k !== "streamId" && k !== "roundIndex" && k !== "type" && k !== "text")) {
      flush();
      deliver(group, channel, frame);
      return;
    }
    if (burst && burst.group === group && burst.channel === channel &&
        burst.first.type === frame.type && burst.first.streamId === frame.streamId &&
        burst.first.roundIndex === frame.roundIndex && burst.tail.length + frame.text.length <= MAX_DELTA_CHARS) {
      burst.tail += frame.text;
      if (!moreQueued) flush();
      return;
    }
    flush();
    const current = { group, channel, first: frame, tail: "" };
    burst = current;
    queueMicrotask(() => { if (burst === current) flush(); });
    deliver(group, channel, frame);
  };
  return { send, flush };
}
