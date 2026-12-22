import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";

export function createBenchmarkRoot(tempDir: string) {
  return mkdtempSync(resolve(tempDir, "transcript-scale-"));
}

// Wait for the writer to close before deleting its fixture or checkout.
export async function runChild(
  signal: AbortSignal, cwd: string, command: string, args: string[], env = process.env, stdout: "ignore" | "inherit" = "ignore",
) {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", stdout, "inherit"] });
  const stop = () => child.kill("SIGTERM");
  signal.addEventListener("abort", stop, { once: true });
  try {
    const [code, killedBy] = await once(child, "close");
    signal.throwIfAborted();
    if (code !== 0) {
      throw Object.assign(new Error(`${command} exited with ${killedBy ?? code}`), { signal: killedBy });
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function removeBenchmarkFiles(root: string, removeWorktree: () => void) {
  try {
    removeWorktree();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function withBenchmarkCleanup(
  root: string, removeWorktree: () => void, run: (signal: AbortSignal) => Promise<void>,
) {
  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => controller.abort(new Error(`Benchmark interrupted by ${signal}`));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    await run(controller.signal);
    controller.signal.throwIfAborted();
  } finally {
    try {
      removeBenchmarkFiles(root, removeWorktree);
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
}
