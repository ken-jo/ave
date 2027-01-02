import type { MxcStartSupport } from "./mxc-windows.js";

/** For a caller that only needs the container's answer, not the coverage measured by the packet watch after it. */
export interface MxcEarlyStartAnswer {
  readonly onAnswer: (support: MxcStartSupport) => void;
  /** Ends the watch, and nothing before it. */
  readonly signal: AbortSignal;
}

const quit = new AbortController();

/** Aborted once Ave quits. A container started in the background takes it, so that none starts or stays without an owner. */
export const mxcQuitSignal: AbortSignal = quit.signal;

/** Closes the listener of a running watch, lets no later one wait, and ends the background starts. */
export function endMxcStartWatches(): void {
  quit.abort();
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
