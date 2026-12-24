import type * as SyncProcess from "../../shared/sync-process.js";

/** `shared/sync-process.js` on `node:child_process`, so a suite's child_process mock also answers (or counts) the direct Windows starts. */
export async function nodeSyncProcess(): Promise<typeof SyncProcess> {
  const childProcess = await import("node:child_process");
  const nodeOptions = ({ ignoreStderr, ...options }: SyncProcess.SyncProcessOptions) =>
    ({ ...options, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", ignoreStderr ? "ignore" : "pipe"] as ("pipe" | "ignore")[], windowsHide: true });
  // Read at each call: a suite may mock only one of the two.
  return {
    spawnProcessSync: (file, args, options = {}) => childProcess.spawnSync(file, args, nodeOptions(options)),
    execProcessSync: (file, args, options = {}) => childProcess.execFileSync(file, args, nodeOptions(options)),
  };
}
