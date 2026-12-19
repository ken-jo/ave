import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";
import { startWindowsBootPathFactsProcess } from "../windows-boot-path-facts-job.js";
import { WindowsBootPathFactsState, type WindowsBootPathFactsCommand } from "../windows-boot-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";

function buildWorker(entry: string): void {
  buildSync({
    entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    banner: { js: `import { createRequire as createFixtureRequire } from "node:module"; const require = createFixtureRequire(${JSON.stringify(resolve("package.json"))});` },
  });
}

it.skipIf(process.platform !== "win32")("terminates the helper at lease expiry while the host thread is blocked", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-facts-expiry-"));
  const entry = join(directory, "worker.mjs");
  const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
  const { windowsAclRequestMs } = TOOL_TIMEOUT_POLICY;
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const { port1, port2 } = new MessageChannel();
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const kernel = koffi.load("kernel32.dll");
  const getHandleInformation = kernel.func("int __stdcall GetHandleInformation(intptr_t, _Out_ uint32_t *)");
  const getProcessId = kernel.func("uint32_t __stdcall GetProcessId(intptr_t)");
  const openProcess = kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
  const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  buildWorker(entry);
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

    port1.postMessage({ expiry: performance.now() + 100, job: child.retirement.job } satisfies WindowsBootPathFactsCommand);
    // Native wait blocks this thread until the lease worker terminates the child.
    const status = wait(processHandle, windowsAclRequestMs);
    if (status !== 0) {
      await exchange.terminate();
      if (workerError) throw workerError;
    }
    expect(status).toBe(0);
    expect(Atomics.load(state, 0)).toBe(WindowsBootPathFactsState.closed);
    expect(await exited).toBe(0);
    expect(workerError).toBeUndefined();
    const { job, parents, processes } = child.retirement;
    for (const handle of [job, ...parents, ...processes]) {
      expect(getHandleInformation(handle, [0])).toBe(1);
    }
  } finally {
    child.signalStop();
    child.terminate();
    await exchange.terminate();
    child.close();
    close(processHandle);
    port1.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32")("closes the job to stop the live helper after termination fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-facts-termination-"));
  const entry = join(directory, "worker.mjs");
  const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const load = koffi.load;
  const kernel = load("kernel32.dll");
  const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const closeAttempts: Array<number | bigint> = [];
  let expectedHandles: Array<number | bigint> = [];
  let track = false;
  let helperWaitAtJobClose: number | undefined;
  let helperWaitAtPipeClose: number | undefined;
  let processHandle: number | bigint | undefined;
  const terminate = vi.fn(() => 0);
  const loadSpy = vi.spyOn(koffi, "load").mockImplementation((...args) => {
    const library = load(...args);
    const bind = library.func.bind(library);
    Object.defineProperty(library, "func", {
      value: (signature: string) => {
        const fn = bind(signature);
        if (signature.includes("TerminateJobObject(")) return terminate;
        if (!signature.includes("CloseHandle(")) return fn;
        return (handle: number | bigint) => {
          if (track && expectedHandles.includes(handle)) {
            if (handle === expectedHandles[0]) helperWaitAtJobClose = wait(processHandle, 0);
            else if (handle === expectedHandles[1]) helperWaitAtPipeClose = wait(processHandle, 0);
            closeAttempts.push(handle);
          }
          return fn(handle);
        };
      },
    });
    return library;
  });
  vi.resetModules();
  try {
    buildWorker(entry);
    const jobModule = await import("../windows-boot-path-facts-job.js");
    const start = vi.spyOn(jobModule, "startWindowsBootPathFactsProcess");
    const { withWindowsBootPathFacts, readWindowsBootPathFacts, stopWindowsRuntimePathFacts } = await import("../windows-boot-path-facts.js");
    try {
      await withWindowsBootPathFacts(entry, async () => {
        const reply = readWindowsBootPathFacts(helper, ["--pin", directory], 1024 * 1024, Buffer.from,
          () => { throw new Error("Expected the session helper"); }, () => helper);
        expect(reply).toBeInstanceOf(Buffer);
      }, () => ({ home: directory, rootIdentity: "fixture-root" }));
      const child = start.mock.results[0]?.value;
      if (!child) throw new Error("Native path facts fixture could not start");
      const { job, parents, processes } = child.retirement;
      expectedHandles = [job, ...parents, ...processes];
      processHandle = child.handles.process;
      expect(wait(processHandle, 0)).toBe(258);
      track = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_000);
      try {
        const failure: unknown = await stopWindowsRuntimePathFacts(controller.signal).catch(error => error);
        expect(controller.signal.aborted).toBe(false);
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([expect.objectContaining({ message: expect.stringContaining("could not be stopped") })]);
        expect(terminate).toHaveBeenCalledOnce();
        expect(helperWaitAtJobClose).toBe(258);
        expect(helperWaitAtPipeClose).toBe(0);
        expect(closeAttempts).toEqual(expectedHandles);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      start.mockRestore();
    }
  } finally {
    track = false;
    for (const handle of expectedHandles) {
      if (!closeAttempts.includes(handle)) close(handle);
    }
    loadSpy.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32")("attempts every native handle close after a close fails", async () => {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const load = koffi.load;
  const closeAttempts: Array<number | bigint> = [];
  let failedHandle: number | bigint | undefined;
  const loadSpy = vi.spyOn(koffi, "load").mockImplementation((...args) => {
    const library = load(...args);
    const bind = library.func.bind(library);
    Object.defineProperty(library, "func", {
      value: (signature: string) => {
        const fn = bind(signature);
        if (!signature.includes("CloseHandle(")) return fn;
        return (handle: number | bigint) => {
          if (failedHandle !== undefined) closeAttempts.push(handle);
          return handle === failedHandle ? 0 : fn(handle);
        };
      },
    });
    return library;
  });
  vi.resetModules();
  try {
    const { startWindowsBootPathFactsProcess } = await import("../windows-boot-path-facts-job.js");
    const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const child = startWindowsBootPathFactsProcess(helper, deadline, error => { throw error; });
    if (!child) throw new Error("Native path facts fixture could not start");
    const { job, parents, processes } = child.retirement;
    const close = load("kernel32.dll").func("int __stdcall CloseHandle(intptr_t)");
    try {
      child.terminate();
      expect(child.exited(deadline)).toBe(true);
      failedHandle = parents[0];
      let failure: unknown;
      try { child.close(); } catch (error) { failure = error; }
      expect(closeAttempts).toEqual([job, ...parents, ...processes]);
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toHaveLength(1);
    } finally {
      // Release the injected failure and any handles left by an interrupted test.
      for (const handle of [job, ...parents, ...processes]) {
        if (handle === failedHandle || !closeAttempts.includes(handle)) close(handle);
      }
    }
  } finally {
    loadSpy.mockRestore();
  }
});
