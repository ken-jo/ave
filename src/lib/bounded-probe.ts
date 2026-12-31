import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

interface ProbeOptions {
  timeout: number;
  maxBytes: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
  windowsHide?: boolean;
}

/** Short host queries only. Reject failures and truncation, even if the process wrote partial output. */
export function runBoundedProbe(
  command: string, args: readonly string[], { timeout, maxBytes, cwd, env, signal, windowsHide }: ProbeOptions,
): Promise<string> {
  if (!isAbsolute(command)) throw new Error("Host probe requires an absolute path");
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout, maxBuffer: maxBytes, cwd, env, signal, windowsHide, shell: false },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}
