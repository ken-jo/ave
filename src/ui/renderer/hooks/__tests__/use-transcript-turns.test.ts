import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { useTranscriptTurns } from "../use-transcript-turns.js";

describe("transcript turns across stream frames", () => {
  const prompt: ChatEntry = { kind: "user", text: "first" };
  const answer: ChatEntry = { kind: "assistant", text: "reply" };
  const next: ChatEntry = { kind: "user", text: "next" };
  const delta: ChatEntry = { kind: "assistant", text: "working", streaming: true };

  it("keeps surviving keys ahead of replayed copies when a page shifts duplicate prompts", () => {
    const saved: ChatEntry = { kind: "user", text: "repeat", messageId: "id" };
    const copy = { ...saved };
    const initialProps: ChatEntry[] = [saved, saved, copy];
    const { result, rerender } = renderHook(rows => useTranscriptTurns(rows, false), { initialProps });
    const [left, right, last] = result.current;
    rerender([{ ...saved }, saved, saved, { ...saved }]);
    const [fresh, firstSurvivor, secondSurvivor, replay] = result.current;
    expect(firstSurvivor.messageKey).toBe(left.messageKey);
    expect(secondSurvivor.messageKey).toBe(right.messageKey);
    expect(replay.messageKey).toBe(last.messageKey);
    expect(fresh.messageKey).not.toBe(left.messageKey);
    expect(firstSurvivor.identity).toBe(right.identity);
    expect(result.current.map(turn => turn.occurrence)).toEqual([0, 1, 2, 3]);
    rerender([fresh.entries[0], { ...saved }, { ...saved }, { ...saved }, { ...saved }]);
    expect(result.current.slice(0, 4).map(turn => turn.messageKey))
      .toEqual([fresh, firstSurvivor, secondSurvivor, replay].map(turn => turn.messageKey));
    expect(new Set(result.current.map(turn => turn.messageKey)).size).toBe(5);
  });

  it("does not rehash surviving immutable prompts on page shifts", () => {
    let reads = 0;
    const saved: ChatEntry = { kind: "user", messageId: "saved", get text() { reads++; return "saved"; } };
    const initialProps: ChatEntry[] = [saved, answer];
    const { result, rerender } = renderHook(rows => useTranscriptTurns(rows, false), { initialProps });
    const identity = result.current[0].identity;
    reads = 0;
    rerender([prompt, answer, saved, answer]);
    expect(result.current[1].identity).toBe(identity);
    expect(reads).toBe(0);
  });

  it("reuses only unchanged turn slices as pages enter and leave the window", () => {
    const tail: ChatEntry[] = [next, delta];
    const { result, rerender } = renderHook(({ entries, live }) => useTranscriptTurns(entries, live), {
      initialProps: { entries: tail, live: false },
    });
    const original = result.current[0];
    const entries = [prompt, answer, ...tail];
    rerender({ entries, live: false });
    const shifted = result.current[1];
    expect(shifted).toMatchObject({ start: 2, followsAnswer: true, messageKey: original.messageKey });
    expect(shifted.entries).toBe(original.entries);
    expect(shifted.classes).toBe(original.classes);
    rerender({ entries: tail, live: false });
    expect(result.current[0]).toMatchObject({ start: 0, followsAnswer: false });
    expect(result.current[0].classes).toBe(original.classes);
    rerender({ entries, live: true });
    expect(result.current[1].classes).not.toBe(original.classes);
    rerender({ entries: [next, answer], live: false });
    expect(result.current[0].entries).toEqual([next, answer]);
    expect(result.current[0].classes).not.toBe(original.classes);
  });

  it("reuses settled turns but rechecks late edits and streaming transitions", () => {
    const initial: ChatEntry[] = [prompt, answer, next];
    const { result, rerender } = renderHook(({ entries, live }) => useTranscriptTurns(entries, live), {
      initialProps: { entries: initial, live: true },
    });
    const [first, last] = result.current;
    const extended = [...initial, delta];
    rerender({ entries: extended, live: true });
    expect(result.current[0]).toBe(first);
    expect(result.current[1]).toMatchObject({ active: true, messageKey: last.messageKey, entries: [next, delta] });
    rerender({ entries: extended, live: false });
    expect(result.current[1]?.active).toBe(false);
    const amended: ChatEntry = { kind: "system", text: "late notice" };
    rerender({ entries: [prompt, amended, next, delta], live: true });
    expect(result.current[0]?.entries).toEqual([prompt, amended]);
    expect(result.current[1]).toMatchObject({ messageKey: last.messageKey, followsAnswer: false });
  });

  it("merges the tail when a prompt disappears and handles rewinding past it", () => {
    const initialProps: ChatEntry[] = [prompt, answer, next, delta];
    const { result, rerender } = renderHook(entries => useTranscriptTurns(entries, true), { initialProps });
    rerender([prompt, answer, { kind: "reasoning", text: "more" }, delta]);
    expect(result.current).toHaveLength(1);
    expect(result.current[0]?.entries).toHaveLength(4);
    rerender([prompt, answer, next]);
    rerender([prompt]);
    expect(result.current).toMatchObject([{ start: 0, entries: [prompt], active: true }]);
  });
});
