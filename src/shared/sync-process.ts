import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { execWindowsSync, spawnWindowsSync, type WindowsSyncProcessOptions } from "./windows-sync-process.js";

// The only product file that starts a program and waits for it on the calling thread, apart from the exceptions in the source guard.
// On Windows Node's own synchronous starts can wait for good while another program reads Ave's window.

export type SyncProcessOptions = WindowsSyncProcessOptions;

const nodeOptions = ({ ignoreStderr, ...options }: SyncProcessOptions) =>
  ({ ...options, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", ignoreStderr ? "ignore" : "pipe"] as ("pipe" | "ignore")[] });

/** `spawnSync` with piped output and a hidden window. */
export function spawnProcessSync(file: string, args: readonly string[], options: SyncProcessOptions = {}): SpawnSyncReturns<Buffer> {
  return process.platform === "win32" ? spawnWindowsSync(file, args, options) : spawnSync(file, args, nodeOptions(options));
}

/** `execFileSync` with piped output and a hidden window. */
export function execProcessSync(file: string, args: readonly string[], options: SyncProcessOptions = {}): Buffer {
  return process.platform === "win32" ? execWindowsSync(file, args, options) : execFileSync(file, args, nodeOptions(options));
}
