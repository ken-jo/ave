import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { useTranscriptTurns } from "../use-transcript-turns.js";

describe("transcript turns across stream frames", () => {
  const prompt: ChatEntry = { kind: "user", text: "first" };
  const answer: ChatEntry = { kind: "assistant", text: "reply" };
  const next: ChatEntry = { kind: "user", text: "next" };
  const delta: ChatEntry = { kind: "assistant", text: "working", streaming: true };

  it("reuses settled turns but rechecks late edits and streaming transitions", () => {
    const { result, rerender } = renderHook(({ entries, live }: { entries: ChatEntry[]; live: boolean }) => useTranscriptTurns(entries, live), {
      initialProps: { entries: [prompt, answer, next], live: true },
    });
    const [first, last] = result.current;
    const entries = [prompt, answer, next, delta];
    rerender({ entries, live: true });
    expect(result.current[0]).toBe(first);
    expect(result.current[1]).toMatchObject({ active: true, messageKey: last.messageKey, entries: [next, delta] });
    rerender({ entries, live: false });
    expect(result.current[1]?.active).toBe(false);
    const amended: ChatEntry = { kind: "system", text: "late notice" };
    rerender({ entries: [prompt, amended, next, delta], live: true });
    expect(result.current[0]?.entries).toEqual([prompt, amended]);
    expect(result.current[1]).toMatchObject({ messageKey: last.messageKey, followsAnswer: false });
  });

  it("merges the tail when a prompt disappears and handles rewinding past it", () => {
    const { result, rerender } = renderHook((entries: ChatEntry[]) => useTranscriptTurns(entries, true), {
      initialProps: [prompt, answer, next, delta],
    });
    rerender([prompt, answer, { kind: "reasoning", text: "more" }, delta]);
    expect(result.current).toHaveLength(1);
    expect(result.current[0]?.entries).toHaveLength(4);
    rerender([prompt, answer, next]);
    rerender([prompt]);
    expect(result.current).toMatchObject([{ start: 0, entries: [prompt], active: true }]);
  });
});
