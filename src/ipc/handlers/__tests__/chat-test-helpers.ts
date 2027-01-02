import type { TurnCallbacks } from "../../../engine/turn/types.js";

/** A completed turn has already acknowledged the matching input. */
export function admittedTurn<T>(result: T) {
  return async (...args: unknown[]): Promise<T> => {
    (args[1] as TurnCallbacks | undefined)?.onInputAdmitted?.();
    return result;
  };
}

export function turnOptions(runTurn: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const call = runTurn.mock.calls[0] as unknown[];
  return call[3] as Record<string, unknown>;
}
