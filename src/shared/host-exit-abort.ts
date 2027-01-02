export class HostExitAbortError extends Error {
  readonly hostExit = true as const;

  constructor() {
    super("application shutdown");
    this.name = "HostExitAbortError";
  }
}

export function isHostExitAbort(reason: unknown): boolean {
  return reason instanceof HostExitAbortError;
}

export class SessionOwnerLostError extends Error {
  constructor(message = "Profile owner lost") {
    super(message);
    this.name = "SessionOwnerLostError";
  }
}

export type InterruptionSource = "host-exit" | "core-lost";

export function interruptionSource(reason: unknown): InterruptionSource | undefined {
  if (isHostExitAbort(reason)) return "host-exit";
  return reason instanceof SessionOwnerLostError ? "core-lost" : undefined;
}

/** Only a closed category crosses the transcript or renderer boundary. */
export function interruptionDetail(reason: unknown): { interruptedBy?: InterruptionSource } {
  const interruptedBy = interruptionSource(reason);
  return interruptedBy ? { interruptedBy } : {};
}

export function isInterruptionSource(value: unknown): value is InterruptionSource {
  return value === "host-exit" || value === "core-lost";
}
