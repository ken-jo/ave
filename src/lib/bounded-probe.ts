import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

/** Short host queries only. A failed or truncated query supplies no evidence, even if it wrote partial output. */
export function runBoundedProbe(
  command: string, args: string[], { timeout, maxBytes, env }: { timeout: number; maxBytes: number; env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  if (!isAbsolute(command)) throw new Error("Host probe requires an absolute path");
  return new Promise(resolve => {
    execFile(command, args, { encoding: "utf8", timeout, maxBuffer: maxBytes, env, shell: false },
      (error, stdout) => resolve(error ? null : stdout));
  });
}
