/**
 * Counts working time. It stands still while a person is asked, and so does every clock it belongs to.
 * Time under a card never counts as working time. A command waits for answers at most 15 minutes in all; after that it asks nothing more and works on to its own limit.
 */
export interface WorkClock {
  /** A person is being asked until the returned function is called. Overlapping questions count once. */
  pause(): () => void;
  /** Call `onEnd` once `limitMs` of working time have passed. `waitMs` bounds the time that all questions of this clock may take together. */
  limit(limitMs: number, onEnd: () => void, waitMs?: number): WorkLimit;
  /** How long a person may still be asked; unbounded for work without a limit. */
  waitLeftMs(): number;
  /** From now on a question stops this clock alone: the work outlives the call that it came from. */
  detach(): void;
}

interface WorkLimit {
  /** The working time is used up, and that ended the work. */
  readonly reached: boolean;
  stop(): void;
}

interface Countdown { hold(): void; resume(): void }

/** @param parent The clock of the work around this one. */
export function createWorkClock(parent?: WorkClock): WorkClock {
  const countdowns = new Set<Countdown>();
  let questions = 0;
  let askedSince = 0;
  let askedMs = 0;
  let mayAskMs = Infinity;
  let outer = parent;
  let resumeOuter: (() => void) | undefined;
  const limit: WorkClock["limit"] = (limitMs, onEnd, waitMs) => {
    if (waitMs !== undefined) mayAskMs = waitMs;
    let remainingMs = limitMs;
    let resumedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reached = false;
    const stop = (): void => {
      countdowns.delete(countdown);
      clearTimeout(timer);
    };
    const end = (): void => {
      if (!countdowns.has(countdown)) return;
      stop();
      reached = true;
      onEnd();
    };
    const countdown: Countdown = {
      hold() {
        clearTimeout(timer);
        remainingMs -= performance.now() - resumedAt;
        if (remainingMs <= 0) end();
      },
      resume() {
        resumedAt = performance.now();
        timer = setTimeout(end, remainingMs);
      },
    };
    countdowns.add(countdown);
    countdown.resume();
    if (questions > 0) countdown.hold();
    return { get reached() { return reached; }, stop };
  };
  return {
    limit,
    waitLeftMs: () => Math.max(0, mayAskMs - askedMs - (questions > 0 ? performance.now() - askedSince : 0)),
    pause() {
      questions += 1;
      if (questions === 1) {
        askedSince = performance.now();
        resumeOuter = outer?.pause();
        for (const countdown of countdowns) countdown.hold();
      }
      let asked = true;
      return () => {
        if (!asked) return;
        asked = false;
        questions -= 1;
        if (questions > 0) return;
        askedMs += performance.now() - askedSince;
        for (const countdown of countdowns) countdown.resume();
        resumeOuter?.();
        resumeOuter = undefined;
      };
    },
    detach() {
      outer = undefined;
      resumeOuter?.();
      resumeOuter = undefined;
    },
  };
}
