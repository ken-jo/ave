// A real pipe and child must prove host stdin closure delivers EOF; spawn stubs cannot establish process liveness behavior.
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ChildProcess } from "node:child_process";

// Capture the child so a test can close the host's end of its stdin — the handle deliberately exposes no stdin, since no host path writes to it. Admission stays open: the sweep this pipe stands in for is the one that never runs when the host dies.
let trackedChild: ChildProcess | undefined;
vi.mock("../../main/managed-child-processes.js", async original => {
  const actual = await original<typeof import("../../main/managed-child-processes.js")>();
  return {
    ...actual,
    spawnManaged: (...args: Parameters<typeof actual.spawnManaged>) => {
      trackedChild = actual.spawnManaged(...args);
      return trackedChild;
    },
  };
});

import { forceKillManagedChildProcesses } from "../../main/managed-child-processes.js";
import { spawnWorker, type OutputOnlyWorker, type SpawnedWorker } from "../worker-spawn.js";

// RunAsNode makes `process.execPath` the Electron binary under this repo's test runner; `ELECTRON_RUN_AS_NODE` makes that binary behave as Node, and is harmless when a plain Node path is supplied instead.
const NODE_COMMAND = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const NODE_ENV = { ELECTRON_RUN_AS_NODE: "1" };
const EXIT_WAIT_MS = 5_000;

function exitOf(worker: SpawnedWorker): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker did not exit")), EXIT_WAIT_MS);
    worker.onExit((info) => {
      clearTimeout(timer);
      resolve(info);
    });
  });
}

let worker: OutputOnlyWorker | undefined;

afterEach(() => {
  worker?.stop();
  worker = undefined;
  trackedChild = undefined;
});

describe("spawnWorker — stdin is the host's liveness pipe (real child)", () => {
  it.skipIf(process.platform === "win32")("emergency shutdown ends a live worker and its same-group subprocess", async () => {
    worker = await spawnWorker({
      pluginId: "liveness-probe", workerId: "process-tree", control: "output-only-v1",
      command: NODE_COMMAND, env: NODE_ENV,
      args: ["-e", `
        const child = require("node:child_process").spawn("/bin/sleep", ["15"], { stdio: "ignore" });
        child.once("spawn", () => process.stdout.write(String(child.pid) + "\\n"));
      `],
    });
    const exited = exitOf(worker);
    let output = "";
    worker.onStdout(chunk => { output += chunk; });
    await vi.waitFor(() => expect(output).toMatch(/^\d+\n$/), { timeout: EXIT_WAIT_MS });
    const descendant = Number(output);
    expect(descendant).toBeGreaterThan(1);
    expect(process.kill(descendant, 0)).toBe(true);
    expect(forceKillManagedChildProcesses("emergency")).toBe(1);
    await expect(exited).resolves.toMatchObject({ signal: "SIGKILL" });
    await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })), { timeout: EXIT_WAIT_MS });
  }, 20_000);

  it("a worker reading stdin exits the moment the host's end closes", async () => {
    worker = await spawnWorker({
      pluginId: "liveness-probe",
      workerId: "reads-stdin",
      control: "output-only-v1",
      command: NODE_COMMAND,
      args: [
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => process.exit(7)); process.stdout.write('ready');",
      ],
      env: NODE_ENV,
    });
    const exited = exitOf(worker);
    // Close only once the worker is reading: an EOF nobody consumes proves nothing about the read.
    await new Promise<void>((resolve) => worker?.onStdout((chunk) => chunk.includes("ready") && resolve()));
    expect(trackedChild?.stdin).toBeDefined();

    // The host never writes to or ends this stream; destroying it is what the OS does to the host's end of the pipe when the host process is gone.
    trackedChild?.stdin?.destroy();

    await expect(exited).resolves.toEqual({ code: 7, signal: null, reason: "exited" });
  }, 20_000);

  it("raises nothing on the host when the worker exits on its own first", async () => {
    const raised: unknown[] = [];
    const record = (err: unknown): void => {
      raised.push(err);
    };
    process.on("uncaughtException", record);
    process.on("unhandledRejection", record);
    try {
      worker = await spawnWorker({
        pluginId: "liveness-probe",
        workerId: "exits-first",
        control: "output-only-v1",
        command: NODE_COMMAND,
        args: ["-e", "process.exit(0)"],
        env: NODE_ENV,
      });
      const exited = exitOf(worker);
      const stdin = trackedChild?.stdin;
      expect(stdin?.listenerCount("error")).toBeGreaterThan(0);

      await expect(exited).resolves.toEqual({ code: 0, signal: null, reason: "exited" });
      // A stream error on the host's end, if one were coming, arrives after the exit; give it the turn it would need.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(raised).toEqual([]);
    } finally {
      process.off("uncaughtException", record);
      process.off("unhandledRejection", record);
    }
  }, 20_000);
});
