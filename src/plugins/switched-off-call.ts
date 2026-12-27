import { AsyncLocalStorage } from "node:async_hooks";

interface SwitchableCall {
  readonly own: AbortSignal | undefined;
  /** Also ends with the extension calls around it. */
  readonly signal: AbortSignal | undefined;
  open: boolean;
}

const calls = new AsyncLocalStorage<SwitchableCall>();

/** Run an extension call that ends early when the person switches its extension off. */
export async function runSwitchableCall<T>(switchedOff: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  const outer = surroundingSwitchOff();
  const signal = outer && switchedOff && outer !== switchedOff ? AbortSignal.any([outer, switchedOff]) : switchedOff ?? outer;
  const frame: SwitchableCall = { own: switchedOff, signal, open: true };
  try {
    return await calls.run(frame, call);
  } finally {
    frame.open = false;
  }
}

/** Ends a tool call that the surrounding extension call makes. Work that outlives that call no longer follows it. */
export function surroundingSwitchOff(): AbortSignal | undefined {
  const call = calls.getStore();
  return call?.open ? call.signal : undefined;
}

/** Whether the extension of the surrounding call was switched off. */
export function callWasSwitchedOff(): boolean {
  return calls.getStore()?.own?.aborted === true;
}
