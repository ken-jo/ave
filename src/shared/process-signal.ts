/**
 * Every signal the host sends goes through here. A child whose start failed has no pid, and Node may still hold a handle
 * for it; the number behind that handle is not one of ours, and 0, -1 and 1 name whole groups or the system. So a signal
 * leaves only for a real process number above 1. A child without one never started: there is nothing to stop, and its
 * failed start arrives as its `error` event. Asking whether a process exists (signal 0) sends nothing and stays direct.
 */
export function isSignalablePid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

/** `child.kill(signal)`; false, with nothing sent, for a child that never started. */
export function killChild(child: { readonly pid?: number | undefined; kill(signal?: NodeJS.Signals): unknown } | undefined, signal?: NodeJS.Signals): boolean {
  return isSignalablePid(child?.pid) && child?.kill(signal) !== false;
}

/** `process.kill(pid, signal)`; an unusable number is answered as a process that is gone (`ESRCH`). */
export function signalProcess(pid: number | undefined, signal: NodeJS.Signals): true {
  return process.kill(usable(pid), signal);
}

/** The same for the POSIX process group `pgid` leads. */
export function signalProcessGroup(pgid: number | undefined, signal: NodeJS.Signals): true {
  return process.kill(-usable(pgid), signal);
}

function usable(pid: number | undefined): number {
  if (isSignalablePid(pid)) return pid;
  throw Object.assign(new Error(`No process to signal: ${String(pid)}`), { code: "ESRCH" });
}
