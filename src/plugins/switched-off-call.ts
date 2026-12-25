import { AsyncLocalStorage } from "node:async_hooks";

const callSignals = new AsyncLocalStorage<AbortSignal | undefined>();

/** Run an extension call that ends early when the person switches off its extension or the one that made it. */
export function runSwitchableCall<T>(switchedOff: AbortSignal | undefined, call: () => T): T {
  const outer = callSignals.getStore();
  const signal = outer && switchedOff && outer !== switchedOff ? AbortSignal.any([outer, switchedOff]) : switchedOff ?? outer;
  return callSignals.run(signal, call);
}

/** The switch-off signal of the surrounding extension call; a tool call that it makes ends with it. */
export function surroundingSwitchOff(): AbortSignal | undefined {
  return callSignals.getStore();
}

/** Whether the surrounding extension call was ended by the switch-off. */
export function callWasSwitchedOff(): boolean {
  return callSignals.getStore()?.aborted === true;
}
