import { describe, expect, it } from "vitest";
import { createLiveTurnFrames } from "../live-turn-frames.js";

const frame = (type: string, more: object = {}) => ({ type, streamId: 4, ...more });

describe("what a running answer has shown", () => {
  it("is everything since the last finished step, in as few frames as it takes", () => {
    const turn = createLiveTurnFrames();
    turn.note(frame("user_message", { messageId: "m1" }));
    for (const text of ["Let ", "me ", "see."]) turn.note(frame("text_delta", { text }));
    expect(turn.current()).toEqual({ streamId: 4, frames: [frame("user_message", { messageId: "m1" }), frame("text_delta", { text: "Let me see." })] });
    turn.note(frame("assistant_round", { messageId: "m2", text: "Let me see." }));
    turn.note(frame("tool_output", { toolUseId: "a", text: "1" }));
    turn.note(frame("tool_output", { toolUseId: "a", text: "2" }));
    turn.note(frame("tool_output", { toolUseId: "a", text: "moved", note: true }));
    turn.note(frame("tool_output", { toolUseId: "b", text: "3" }));
    expect(turn.current()?.frames.map(({ type, text }) => [type, text])).toEqual([
      ["assistant_round", "Let me see."], ["tool_output", "12"], ["tool_output", "moved"], ["tool_output", "3"],
    ]);
  });

  it("is nothing once the answer is complete, and starts again with the next one", () => {
    const turn = createLiveTurnFrames();
    turn.note(frame("text_delta", { text: "old" }));
    turn.note(frame("done"));
    turn.note(frame("suggested_replies"));
    expect(turn.current()).toBeUndefined();
    turn.note({ type: "text_delta", streamId: 5, text: "new" });
    expect(turn.current()).toEqual({ streamId: 5, frames: [{ type: "text_delta", streamId: 5, text: "new" }] });
  });
});
