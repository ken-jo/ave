import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll } from "vitest";

/** Above 4,194,304, the highest process number Linux gives out (macOS stops at 99,998): a signal that slips through reaches nobody. */
export const MADE_UP_PID = 2_000_000_000;

/**
 * For every test file that gives a made-up child a number: a signal leaves only for a process the file really started, or
 * for its group. Any other is answered as for a process that is gone. Signal 0 only asks and gets the real answer. A test
 * may put its own spy on top.
 */
export function withoutRealSignals(): void {
  const started = new Set<number>();
  const kill = process.kill;
  // The real module, also where a test file replaces it.
  const prototype = process.getBuiltinModule("node:child_process").ChildProcess.prototype as unknown as { spawn(this: ChildProcess, options: unknown): unknown };
  const spawn = prototype.spawn;
  beforeAll(() => {
    prototype.spawn = function (options) {
      const result = spawn.call(this, options);
      if (this.pid !== undefined) started.add(this.pid);
      return result;
    };
    process.kill = (pid, signal) => {
      if (signal === 0 || started.has(Math.abs(pid))) return kill.call(process, pid, signal);
      throw Object.assign(new Error(`No process to signal in a test: ${pid}`), { code: "ESRCH" });
    };
  });
  afterAll(() => {
    prototype.spawn = spawn;
    process.kill = kill;
  });
}

/** Managed children with the tree kill as a direct one. A made-up child has no tree, and Windows would start taskkill for it. */
export function withDirectTreeKill(actual: typeof import("../../main/managed-child-processes.js")): typeof actual {
  return { ...actual, forceKillManagedChildProcess: (child) => { child.kill("SIGKILL"); } };
}
