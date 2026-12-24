import { spawn } from "node:child_process";
import type * as ManagedChildProcesses from "../../main/managed-child-processes.js";

/** For tests that fake `spawn`: the program starts without the launch gate, whose shell and release pipe a fake child lacks. */
export function withoutLaunchGate(actual: typeof ManagedChildProcesses): typeof ManagedChildProcesses {
  return {
    ...actual,
    spawnGatedManagedProcess: async (command, args, options, { label, onSpawn }) => {
      const child = spawn(command, args, options);
      onSpawn(child);
      actual.trackManagedChildProcess(child, { label, killProcessGroup: true });
      return child;
    },
  };
}
