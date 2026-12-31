import type { ChildProcess } from "node:child_process";
import { killChild, signalProcessGroup } from "../shared/process-signal.js";

type TerminableChild = Pick<ChildProcess, "exitCode" | "signalCode" | "kill"> & { readonly pid?: number | undefined };

export interface TerminateChildOptions {
  /** The child leads its own process group (spawned `detached` on POSIX): signal the whole group, so
   * what it started goes with it. Ignored on Windows, where `detached` means a new console instead. */
  readonly processGroup?: boolean;
  /** Told the outcome of each signal sent; `delivered` is false when the OS did not accept it. */
  readonly onSignal?: (name: NodeJS.Signals, delivered: boolean) => void;
}

function signal(child: TerminableChild, name: NodeJS.Signals, group: boolean): boolean {
  if (group && child.pid !== undefined && child.pid > 1) {
    try {
      signalProcessGroup(child.pid, name);
      return true;
    } catch {
      // The group may already be gone; signal the child itself below.
    }
  }
  return killChild(child, name);
}

/** Ask a child to stop, then force it down if SIGTERM has not produced an exit. `ChildProcess.killed` only means that Node successfully sent
 * a signal. It becomes true immediately after SIGTERM even while the process is still alive, so it must not be used as the force-kill guard. */
export function terminateChildProcess(
  child: TerminableChild,
  forceAfterMs = 2_000,
  options: TerminateChildOptions = {},
): ReturnType<typeof setTimeout> {
  const group = options.processGroup === true && process.platform !== "win32";
  const send = (name: NodeJS.Signals): void => {
    let delivered = false;
    try {
      delivered = signal(child, name, group);
    } catch {
      // A failed signal does not prove the child is gone: the force signal still follows, and the caller owns the child until exit/close.
    }
    options.onSignal?.(name, delivered);
  };
  send("SIGTERM");
  const forceTimer = setTimeout(() => {
    if (group || (child.exitCode === null && child.signalCode === null)) {
      send("SIGKILL");
    }
  }, forceAfterMs);
  const nodeTimer = forceTimer as ReturnType<typeof setTimeout> & { unref?: () => void };
  nodeTimer.unref?.();
  return forceTimer;
}
