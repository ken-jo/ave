import { describe, expect, it } from "vitest";
import type { GenericMessage } from "../../llm/types.js";
import { memoryTurnQuery } from "../memory-query.js";

describe("memoryTurnQuery", () => {
  it("carries the last turn-opening message and the assistant's final reply to it", () => {
    const history: GenericMessage[] = [
      { role: "user", content: "an older question" },
      { role: "assistant", content: "an older answer" },
      { role: "user", content: [{ type: "text", text: "where is the vitest config?" }] },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", input: {} }] },
      { role: "tool_result", toolUseId: "t1", content: "file body" },
      { role: "user", content: "host guidance", meta: { withinTurn: true } },
      { role: "assistant", content: "At the root: vitest.config.ts." },
    ];
    expect(memoryTurnQuery("then what runs it?", history)).toEqual({
      text: "then what runs it?",
      previousTurns: ["where is the vitest config?", "At the root: vitest.config.ts."],
    });
  });

  it("has no earlier turns on a fresh conversation and caps long ones", () => {
    expect(memoryTurnQuery("hi", [])).toEqual({ text: "hi", previousTurns: [] });
    const long = "x".repeat(5_000);
    const query = memoryTurnQuery("next", [{ role: "user", content: long }]);
    expect(query.previousTurns).toEqual(["x".repeat(1_000)]);
  });
});
