/** Timing for the sub-steps of one boot phase, logged like the phase marks but without moving the phase clock. */
export interface BootStepLog {
  info(fields: { phase: string; durationMs: number }, message: string): void;
  warn(fields: { phase: string; lastStep: string; pendingMs: number }, message: string): void;
}

export interface BootStepMarks {
  /** The step that just finished, timed from the previous mark. */
  mark(step: string): void;
  /** A step timed by the callee. */
  record(step: string, durationMs: number): void;
  /** Stops the watchdog once the phase has completed or failed. */
  done(): void;
}

/**
 * Marks print when a step finishes, so after a stall the last mark names the step that never returned. If the phase is still open after
 * `watchdogMs`, one warning names the last finished step: it can only fire while the event loop runs, so its absence means a synchronous block and
 * its presence a pending await.
 */
export function createBootStepMarks(log: BootStepLog, phase: string, watchdogMs: number): BootStepMarks {
  const opened = performance.now();
  let stepStarted = opened;
  let lastStep = "start";
  const emit = (step: string, durationMs: number): void => {
    lastStep = step;
    log.info({ phase: `${phase}-${step}`, durationMs: Math.round(durationMs) }, "boot: phase completed");
  };
  const watchdog = setTimeout(() => {
    log.warn({ phase, lastStep, pendingMs: Math.round(performance.now() - opened) }, "boot: phase still pending");
  }, watchdogMs);
  watchdog.unref?.();
  return {
    mark(step) {
      const now = performance.now();
      emit(step, now - stepStarted);
      stepStarted = now;
    },
    record(step, durationMs) {
      emit(step, durationMs);
      stepStarted = performance.now();
    },
    done() { clearTimeout(watchdog); },
  };
}
