import { raceWithAbort } from "../shared/abortable-deadline.js";

let admission: Promise<void> | undefined;

/** Boot publishes this before exposing the desktop entry points. Failure leaves admission closed. */
export function publishStartupAdmission(ready: Promise<void>, startupSignal?: AbortSignal): void {
  const gate = raceWithAbort(ready, startupSignal).then(() => startupSignal?.throwIfAborted());
  admission = gate;
  void gate.then(() => {
    if (admission === gate) admission = undefined;
  }, () => { /* Keep the rejected gate for subsequent requests. */ });
}

export function pendingStartupAdmission(signal?: AbortSignal): Promise<void> | undefined {
  return admission && raceWithAbort(admission, signal);
}
