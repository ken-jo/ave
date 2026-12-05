import type { ChildProcess } from "node:child_process";
import { terminateChildProcess } from "../tools/terminate-child-process.js";

// Terminate a child unless it already exited, clearing the force timer on exit.
export function terminateChildBestEffort(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    const forceTimer = terminateChildProcess(child, 3_000);
    const clearForceTimer = (): void => clearTimeout(forceTimer);
    child.once("exit", clearForceTimer);
    child.once("close", clearForceTimer);
  } catch {
    // Already gone.
  }
}
