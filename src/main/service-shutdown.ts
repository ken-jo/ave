import type { shutdownRuntime } from "../boot/shutdown-runtime.js";

let runtime: typeof shutdownRuntime | undefined;

export function bindServiceShutdown(cleanup: typeof shutdownRuntime): void {
  if (runtime) throw new Error("Service shutdown is already bound");
  runtime = cleanup;
}

export function getServiceShutdown() {
  return runtime;
}

export function requireServiceShutdown() {
  if (!runtime) throw new Error("Service shutdown is not bound");
  return runtime;
}
