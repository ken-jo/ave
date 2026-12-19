import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { buildSync } from "esbuild";
import { expect, it } from "vitest";
import { WindowsBootPathFactsCleanup, WindowsBootPathFactsState, type WindowsBootPathFactsCommand } from "../windows-boot-path-facts.js";
import { startWindowsBootPathFactsProcess } from "../windows-boot-path-facts-job.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";

it.skipIf(process.platform !== "win32")("closes native handles at lease expiry while the host thread is blocked", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-facts-expiry-"));
  const entry = join(directory, "worker.mjs");
  const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
  const { windowsAclRequestMs } = TOOL_TIMEOUT_POLICY;
  const { index, unclaimed, host, worker, completionIndex, completed, stateLength } = WindowsBootPathFactsCleanup;
  const state = new Int32Array(new SharedArrayBuffer(stateLength * Int32Array.BYTES_PER_ELEMENT));
  const { port1, port2 } = new MessageChannel();
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const kernel = koffi.load("kernel32.dll");
  const getHandleInformation = kernel.func("int __stdcall GetHandleInformation(intptr_t, _Out_ uint32_t *)");
  const getProcessId = kernel.func("uint32_t __stdcall GetProcessId(intptr_t)");
  const openProcess = kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
  const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  buildSync({
    entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    banner: { js: `import { createRequire as createFixtureRequire } from "node:module"; const require = createFixtureRequire(${JSON.stringify(resolve("package.json"))});` },
  });
  const child = startWindowsBootPathFactsProcess(helper, performance.now() + windowsAclRequestMs, error => { throw error; });
  if (!child) throw new Error("Native path facts fixture could not start");
  const processHandle = openProcess(0x100000, 0, getProcessId(child.handles.process));
  const exchange = new Worker(entry, { workerData: { port: port2, state, handles: child.handles, runtime: false }, transferList: [port2], execArgv: [] });
  const exited = new Promise<number>(resolveExit => exchange.once("exit", resolveExit));
  let workerError: unknown;
  exchange.on("error", error => { workerError = error; });
  try {
    expect(processHandle).toBeTruthy();
    const args = Buffer.from(`--pin\0${directory}`, "utf16le");
    const frame = Buffer.alloc(8 + args.length);
    frame.writeUInt32LE(args.length);
    frame.writeUInt32LE(1, 4);
    args.copy(frame, 8);
    const { waiting, replied } = WindowsBootPathFactsState;
    port1.postMessage({ id: 1, frame, maxBytes: 1024 * 1024,
      deadline: performance.now() + windowsAclRequestMs } satisfies WindowsBootPathFactsCommand);
    Atomics.wait(state, 0, waiting, windowsAclRequestMs);
    expect(Atomics.load(state, 0)).toBe(replied);
    expect(receiveMessageOnPort(port1)?.message).toMatchObject({ kind: "facts" });

    port1.postMessage({ expiry: performance.now() + 100, retirement: child.retirement } satisfies WindowsBootPathFactsCommand);
    // Native wait blocks this thread until the lease worker terminates the child.
    const status = wait(processHandle, windowsAclRequestMs);
    if (status !== 0) {
      await exchange.terminate();
      if (workerError) throw workerError;
    }
    expect(status).toBe(0);
    expect(Atomics.load(state, 0)).toBe(WindowsBootPathFactsState.closed);
    expect(Atomics.load(state, index)).toBe(worker);
    expect(await exited).toBe(0);
    expect(Atomics.load(state, completionIndex)).toBe(completed);
    expect(workerError).toBeUndefined();
    const { job, parents, processes } = child.retirement;
    for (const handle of [job, ...parents, ...processes]) {
      expect(getHandleInformation(handle, [0])).toBe(0);
    }
  } finally {
    if (Atomics.compareExchange(state, index, unclaimed, host) === unclaimed) {
      child.signalStop();
      child.terminate();
      await exchange.terminate();
      child.close();
    }
    close(processHandle);
    port1.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
