import type { LiveChatHistory } from "../shared/chat-history-types.js";

type Frame = Record<string, unknown>;
const joins = ({ type, note }: Frame) => type === "text_delta" || type === "reasoning_delta" || (type === "tool_output" && note !== true);

/**
 * What a running answer has shown since its last finished step: the saved rows hold the steps before it, and a tile that opens the
 * conversation now has missed the rest.
 */
export function createLiveTurnFrames() {
  let streamId: number | undefined;
  let frames: Frame[] = [];
  return {
    note(frame: Frame): void {
      if (typeof frame.streamId !== "number" || frame.type === "suggested_replies") return;
      if (frame.type === "done" || frame.type === "error") {
        if (frame.streamId === streamId) streamId = undefined;
        frames = [];
        return;
      }
      if (frame.streamId !== streamId || frame.type === "assistant_round") frames = [];
      streamId = frame.streamId;
      const last = frames.at(-1);
      if (last && joins(last) && joins(frame) && last.type === frame.type && last.toolUseId === frame.toolUseId) {
        frames[frames.length - 1] = { ...last, text: `${String(last.text)}${String(frame.text)}` };
      } else frames.push(frame);
    },
    current: (): LiveChatHistory["live"] => streamId === undefined ? undefined : { streamId, frames: [...frames] },
  };
}
