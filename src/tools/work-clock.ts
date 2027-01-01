/** Counts working time. It stands still while a person is asked, and so does every clock it belongs to. */
export interface WorkClock {
  /** A person is being asked until the returned function is called. Overlapping questions count once. */
  pause(): () => void;
  /** Call `onEnd` once `limitMs` of working time have passed. */
  limit(limitMs: number, onEnd: () => void, questionEndMs?: number): WorkLimit;
  /** From now on a question stops this clock alone: the work outlives the call that it came from. */
  detach(): void;
}

interface WorkLimit {
  /** `question`: the hard end that the first question set, not the working time. */
  readonly endedBy: "work" | "question" | undefined;
  stop(): void;
}

interface Countdown { hold(): void; resume(): void }

/** @param parent The clock of the work around this one. */
export function createWorkClock(parent?: WorkClock): WorkClock {
  const countdowns = new Set<Countdown>();
  let questions = 0;
  let outer = parent;
  let resumeOuter: (() => void) | undefined;
  const limit: WorkClock["limit"] = (limitMs, onEnd, questionEndMs) => {
    const startedAt = performance.now();
    let remainingMs = limitMs;
    let resumedAt = startedAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hardEnd: ReturnType<typeof setTimeout> | undefined;
    let endedBy: WorkLimit["endedBy"];
    const stop = (): void => {
      countdowns.delete(countdown);
      clearTimeout(timer);
      clearTimeout(hardEnd);
    };
    const end = (by: "work" | "question"): void => {
      if (!countdowns.has(countdown)) return;
      stop();
      endedBy = by;
      onEnd();
    };
    const countdown: Countdown = {
      hold() {
        clearTimeout(timer);
        const now = performance.now();
        remainingMs -= now - resumedAt;
        if (remainingMs <= 0) return end("work");
        if (questionEndMs === undefined || hardEnd !== undefined) return;
        // A card never shortens a command below its own limit; 15 minutes after the first card is the end of the waiting, not of the work.
        // Past both, the command ends, also when no card is open and working time is left.
        const ownEndMs = startedAt + limitMs - now;
        hardEnd = setTimeout(() => end(ownEndMs > questionEndMs ? "work" : "question"), Math.max(questionEndMs, ownEndMs));
      },
      resume() {
        resumedAt = performance.now();
        timer = setTimeout(() => end("work"), remainingMs);
      },
    };
    countdowns.add(countdown);
    countdown.resume();
    if (questions > 0) countdown.hold();
    return { get endedBy() { return endedBy; }, stop };
  };
  return {
    limit,
    pause() {
      questions += 1;
      if (questions === 1) {
        resumeOuter = outer?.pause();
        for (const countdown of countdowns) countdown.hold();
      }
      let asked = true;
      return () => {
        if (!asked) return;
        asked = false;
        questions -= 1;
        if (questions > 0) return;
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
