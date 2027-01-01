import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkClock } from "../work-clock.js";

const LIMIT = 120_000;
const MINUTE = 60_000;
const WAIT = 15 * MINUTE;

describe("working time around questions to a person", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
  afterEach(() => vi.useRealTimers());

  function limited(limitMs = LIMIT, parent?: ReturnType<typeof createWorkClock>) {
    const clock = createWorkClock(parent);
    const ended = vi.fn();
    return { clock, ended, limit: clock.limit(limitMs, ended, WAIT) };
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
    expect(limit.reached).toBe(true);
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

  it.each([
    [MINUTE, 20 * MINUTE, 6 * MINUTE, 25 * MINUTE], // limit 20 min, card open from minute 1 to 6
    [10_000, LIMIT, 10_000 + 14 * MINUTE, 16 * MINUTE], // limit 2 min, answered after 14 min: the other 110 s are still there
  ])("asked at %i ms with a limit of %i ms and answered at %i ms, works until %i ms", (askedAt, limitMs, answeredAt, endsAt) => {
    const { clock, ended, limit } = limited(limitMs);
    vi.advanceTimersByTime(askedAt);
    const answered = clock.pause();
    vi.advanceTimersByTime(answeredAt - askedAt);
    answered();
    vi.advanceTimersByTime(endsAt - answeredAt - 1);
    expect(ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ended).toHaveBeenCalledOnce();
    expect(limit.reached).toBe(true);
  });

  it("adds up the time of all questions, not the time since the first one", () => {
    const { clock } = limited(60 * MINUTE);
    vi.advanceTimersByTime(MINUTE);
    const first = clock.pause();
    vi.advanceTimersByTime(5_000);
    first();
    vi.advanceTimersByTime(19 * MINUTE);
    expect(clock.waitLeftMs()).toBe(WAIT - 5_000);
    const second = clock.pause();
    vi.advanceTimersByTime(MINUTE);
    const third = clock.pause();
    vi.advanceTimersByTime(MINUTE);
    second();
    vi.advanceTimersByTime(MINUTE);
    expect(clock.waitLeftMs()).toBe(WAIT - 5_000 - 3 * MINUTE);
    third();
    vi.advanceTimersByTime(MINUTE);
    expect(clock.waitLeftMs()).toBe(WAIT - 5_000 - 3 * MINUTE);
  });

  it("leaves no time to ask after 15 minutes, and all the working time", () => {
    const { clock, ended } = limited();
    const answered = clock.pause();
    vi.advanceTimersByTime(WAIT + 1);
    expect(clock.waitLeftMs()).toBe(0);
    answered();
    vi.advanceTimersByTime(LIMIT - 1);
    expect(ended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ended).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not bound the questions of work without a limit", () => {
    const clock = createWorkClock();
    clock.pause();
    vi.advanceTimersByTime(WAIT * 2);
    expect(clock.waitLeftMs()).toBe(Infinity);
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
