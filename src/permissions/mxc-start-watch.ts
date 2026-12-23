import type { MxcStartSupport } from "./mxc-windows.js";

/** For a caller that only needs the container's answer, not the coverage measured by the packet watch after it. */
export interface MxcEarlyStartAnswer {
  readonly onAnswer: (support: MxcStartSupport) => void;
  /** Ends the watch, and nothing before it. */
  readonly signal: AbortSignal;
}

const quit = new AbortController();
let watching: Promise<unknown> = Promise.resolve();

/** Closes the listener of a running watch and lets no later one wait. */
export function endMxcStartWatches(): void {
  quit.abort();
}

/**
 * Runs the whole check, but hands over its answer when the container has exited. The packet watch goes on and still
 * reports what it sees. The next check waits for it, so no second watch runs beside it.
 */
export async function answerBeforeWatchEnds(
  check: (early: MxcEarlyStartAnswer) => Promise<MxcStartSupport>,
): Promise<MxcStartSupport> {
  await watching;
  return await new Promise((resolve, reject) => {
    const whole = Promise.resolve().then(() => check({
      signal: quit.signal,
      onAnswer: (support) => {
        watching = Promise.allSettled([watching, whole]);
        resolve(support);
      },
    }));
    whole.then(resolve, reject);
  });
}
