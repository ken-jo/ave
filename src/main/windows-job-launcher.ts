import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { join, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { getHostResources } from "./host-resources.js";
import { withVerifiedWindowsExecutable } from "../../scripts/lib/windows-locked-executable.mjs";
import { windowsJobCoreImage } from "./windows-paths/query-core.js";

export function resolveWindowsJobLauncher(): string {
  const core = windowsJobCoreImage();
  if (core) return core.binary;
  const root = getHostResources().resourcePath;
  const binary = join(root, "windows-job", process.arch, "ave-job.exe");
  if (!existsSync(binary)) throw new Error(`Windows job launcher is missing: ${binary}. Build the Windows native assets first.`);
  return binary;
}

type Command = { executable: string; args: string[] };

// A held command has already chosen its launcher before the final policy check.
// Recheck selection and keep the exact image locked through synchronous creation.
// The owner pipe, job and verdict always belong to this one child, never to stdio RPC.
export function withWindowsJobImage<T extends ChildProcess>(target: Command, job: boolean, start: (command: Command) => T): T {
  const core = job && windowsJobCoreImage();
  if (!core) return start(target);
  if (target.executable !== core.binary) throw new Error("Windows job launcher changed before execution");
  return withVerifiedWindowsExecutable(core.binary, core.digest, executable =>
    start({ executable, args: ["--windows-job", ...target.args] }));
}

// PID and lifecycle events belong to the helper. Keep stdin open until disposal; ending it or calling kill() releases the job. Never expose it as
// command input. Target launch failures emit a diagnostic and exit 125, not a spawn error event.
export function spawnWindowsJobProcess(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  hold?: { readonly launcherArgs: readonly string[]; readonly stdio: readonly "pipe"[] | undefined },
): ChildProcessByStdio<Writable, Readable, Readable> {
  if (process.platform !== "win32") throw new Error("Windows job launcher requires Windows");
  if (!win32.isAbsolute(executable)) throw new Error("Windows job launcher requires an absolute executable path");
  const target = { executable: resolveWindowsJobLauncher(), args: [...hold?.launcherArgs ?? [], executable, ...args] };
  return withWindowsJobImage(target, true, command => spawn(command.executable, command.args, {
    ...options,
    windowsHide: true,
    stdio: [...hold?.stdio ?? ["pipe", "pipe", "pipe"]],
  }) as ChildProcessByStdio<Writable, Readable, Readable>);
}
