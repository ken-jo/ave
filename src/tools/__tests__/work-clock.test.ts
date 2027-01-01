import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkClock } from "../work-clock.js";

const LIMIT = 120_000;
const QUESTION_END = 900_000;

describe("working time around questions to a person", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
  afterEach(() => vi.useRealTimers());

  function limited(limitMs = LIMIT, parent?: ReturnType<typeof createWorkClock>) {
    const clock = createWorkClock(parent);
    const ended = vi.fn();
    return { clock, ended, limit: clock.limit(limitMs, ended, QUESTION_END) };
  }

  it("counts only the work before and after one question, also when the answer comes after the limit", () => {
    const { clock, ended, limit } = limited();
    vi.advanceTimersByTime(100_000);
    const answered = clock.pause();
    vi.advanceTimersByTime(290_000);
    expect(ended).not.toHaveBeenCalled();
    answered();
    answered();
    vi.advanceTimersByTime(19_999);
    expect(ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ended).toHaveBeenCalledOnce();
    expect(limit.endedBy).toBe("work");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts overlapping questions once and goes on when the last one is gone", () => {
    const { clock, ended } = limited();
    const first = clock.pause();
    vi.advanceTimersByTime(60_000);
    const second = clock.pause();
    vi.advanceTimersByTime(60_000);
    first();
    vi.advanceTimersByTime(60_000);
    second();
    vi.advanceTimersByTime(LIMIT - 1);
    expect(ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("ends 15 minutes after the first question opened, whether one is open then or not", () => {
    for (const answeredAfter of [undefined, 899_000]) {
      const { clock, ended, limit } = limited();
      vi.advanceTimersByTime(10_000);
      const answered = clock.pause();
      vi.advanceTimersByTime(answeredAfter ?? 0);
      if (answeredAfter !== undefined) answered();
      vi.advanceTimersByTime(QUESTION_END - (answeredAfter ?? 0) - 1);
      expect(ended).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(ended).toHaveBeenCalledOnce();
      expect(limit.endedBy).toBe("question");
      answered();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("never ends work sooner than its own limit without questions", () => {
    const { clock, ended, limit } = limited(1_800_000);
    vi.advanceTimersByTime(10_000);
    const answered = clock.pause();
    vi.advanceTimersByTime(5_000);
    answered();
    vi.advanceTimersByTime(1_784_999);
    expect(ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(limit.endedBy).toBe("question");
  });

  it("starts no hard end for a question that was answered before the work began", () => {
    const clock = createWorkClock();
    clock.pause()();
    const ended = vi.fn();
    const limit = clock.limit(1_000_000, ended, QUESTION_END);
    vi.advanceTimersByTime(QUESTION_END);
    expect(ended).not.toHaveBeenCalled();
    limit.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the clock around it too, until the work is detached", () => {
    const call = limited();
    const command = limited(LIMIT, call.clock);
    const answered = command.clock.pause();
    vi.advanceTimersByTime(LIMIT * 2);
    expect(call.ended).not.toHaveBeenCalled();
    command.clock.detach();
    vi.advanceTimersByTime(LIMIT);
    expect(call.ended).toHaveBeenCalledOnce();
    expect(command.ended).not.toHaveBeenCalled();
    answered();
    vi.advanceTimersByTime(LIMIT);
    expect(command.ended).toHaveBeenCalledOnce();
  });
});
