import { spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from "node:child_process";
import { forceKillManagedChildProcess } from "../main/managed-child-processes.js";
import { spawnHostGitIfWorkspaceFree } from "./host-git.js";
import { execProcessSync } from "./sync-process.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { killChild } from "./process-signal.js";

interface ProbeOutput {
  stdout: string;
  stderr?: string;
  exitCode?: number;
}

type ProbeOptions = Pick<ExecFileOptions, "cwd" | "env">;
const MAX_STDOUT_BYTES = 4096;
const MAX_WORKSPACE_STDOUT_BYTES = 1024 * 1024;

export function runGitProbeSync(path: string, args: string[], options: ProbeOptions): ProbeOutput {
  try {
    const stdout = execProcessSync(path, args, {
      ...options, timeout: TOOL_TIMEOUT_POLICY.projectGitQueryMs, maxBuffer: MAX_STDOUT_BYTES, ignoreStderr: true,
    });
    return { stdout: stdout.toString("utf8"), exitCode: 0 };
  } catch (error) {
    return { stdout: "", exitCode: (error as { status?: number }).status };
  }
}

export function runGitProbeAsync(path: string, args: string[], options: ProbeOptions & {
  readonly workspace?: string;
  readonly captureStderr?: boolean;
  readonly signal?: AbortSignal;
}, deadline?: number): Promise<ProbeOutput> {
  const { workspace, captureStderr, signal, ...processOptions } = options;
  const spawnOptions: SpawnOptions = { ...processOptions, windowsHide: true, stdio: ["ignore", "pipe", captureStderr ? "pipe" : "ignore"] };
  const probeDeadline = Math.min(performance.now() + TOOL_TIMEOUT_POLICY.projectGitQueryMs, deadline ?? Infinity);
  // Installation probes only inspect the executable. Repository probes must supply the workspace even when cwd differs.
  return collectGitProbe(() => workspace === undefined ? spawn(path, args, spawnOptions)
    : spawnHostGitIfWorkspaceFree(workspace, path, args, spawnOptions, probeDeadline), probeDeadline, MAX_STDOUT_BYTES, signal);
}

export function runWorkspaceGitProbe(path: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProbeOutput> {
  const deadline = performance.now() + TOOL_TIMEOUT_POLICY.gitWorkspaceProbeMs;
  return collectGitProbe(() => spawnHostGitIfWorkspaceFree(cwd, path, args, {
    cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
  }, deadline), deadline, MAX_WORKSPACE_STDOUT_BYTES, signal);
}

function collectGitProbe(start: () => ChildProcess | "held" | "no-folder", deadline: number, maxOutputBytes: number, signal?: AbortSignal): Promise<ProbeOutput> {
  if (performance.now() >= deadline || signal?.aborted) return Promise.resolve({ stdout: "" });
  return new Promise<ProbeOutput>((resolve) => {
    const child = start();
    if (typeof child === "string") {
      resolve({ stdout: "" });
      return;
    }
    const { stdout, stderr } = child;
    if (!stdout) throw new Error("Git probe must pipe stdout");
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const settle = (result: ProbeOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(result);
    };
    // A descendant that inherited stdout can hold `close` open indefinitely: settle first, then release the pipe and kill the tree.
    const stop = () => {
      if (settled) return;
      settle({ stdout: "" });
      stdout.destroy();
      stderr?.destroy();
      try {
        // The Windows tree kill runs asynchronously; elsewhere the undetached probe gets a plain signal, keeping sync child APIs off discovery.
        if (process.platform === "win32") void forceKillManagedChildProcess(child, "host git probe stopped");
        else killChild(child);
      } catch {
        // The probe has already settled as unavailable.
      }
    };
    const timer = setTimeout(stop, Math.ceil(deadline - performance.now()));
    timer.unref();
    signal?.addEventListener("abort", stop, { once: true });
    const append = (target: Buffer[], chunk: Buffer): void => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) stop();
      else target.push(chunk);
    };
    stdout.on("data", (chunk: Buffer) => append(chunks, chunk));
    stderr?.on("data", (chunk: Buffer) => append(errors, chunk));
    child.on("error", () => settle({ stdout: "" }));
    child.once("close", (code) => settle({ stdout: Buffer.concat(chunks).toString("utf8"), exitCode: code ?? undefined,
      ...(stderr ? { stderr: Buffer.concat(errors).toString("utf8") } : {}) }));
  }).catch(() => ({ stdout: "" }));
}
