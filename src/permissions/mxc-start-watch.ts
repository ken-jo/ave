import type { MxcStartSupport } from "./mxc-windows.js";

/** For a caller that only needs the container's answer, not the coverage measured by the packet watch after it. */
export interface MxcEarlyStartAnswer {
  readonly onAnswer: (support: MxcStartSupport) => void;
  /** Ends the watch, and nothing before it. */
  readonly signal: AbortSignal;
}

const quit = new AbortController();
// Each probe has its own listener and nonce. Bound the resources even if checks
// repeatedly exit faster than the packet observation window.
const watching = new Set<Promise<void>>();

/** Closes the listener of a running watch and lets no later one wait. */
export function endMxcStartWatches(): void {
  quit.abort();
}

/**
 * Runs the whole check, but hands over its answer when the container has exited. The packet watch goes on and still
 * reports what it sees. A subsequent check can start beside one outstanding watch.
 * Loss checks still await their own full result directly.
 */
export async function answerBeforeWatchEnds(
  check: (early: MxcEarlyStartAnswer) => Promise<MxcStartSupport>,
): Promise<MxcStartSupport> {
  while (watching.size >= 2) await Promise.race(watching);
  return await new Promise((resolve, reject) => {
    const whole = Promise.resolve()
      .then(() => check({ signal: quit.signal, onAnswer: resolve }))
      .then(resolve, reject)
      .finally(() => { watching.delete(whole); });
    watching.add(whole);
  });
}

/** The boot check owns both the exit answer and the eventual network measurement. */
export async function checkBootStart(check: (early: MxcEarlyStartAnswer) => Promise<MxcStartSupport>) {
  let started!: (support: MxcStartSupport) => void;
  const exit = new Promise<MxcStartSupport>(resolve => { started = resolve; });
  const measurement = check({ signal: quit.signal, onAnswer: support => {
    if (support.state === "available" && !quit.signal.aborted) started(support);
  } });
  const support = await Promise.race([measurement, exit]);
  return { support, measurement };
}
