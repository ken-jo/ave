import { createRequire } from "node:module";
import type * as Ffi from "koffi";
import { windowsPathKindHelperUnavailable } from "../main/windows-path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { windowsCommandLine } from "./windows-command-line.js";

type Handle = number | bigint;

export interface WindowsBootPathFactsHandles {
  readonly input: Handle;
  readonly output: Handle;
  readonly process: Handle;
}

const PIPE_CHUNK_BYTES = 64 * 1024;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const BROKEN_PIPE_ERRORS = [109, 232];
const ERROR_NOT_FOUND = 1168;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = 0x20000;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000d;
const EXTENDED_STARTUPINFO_PRESENT = 0x80000;
const CREATE_NO_WINDOW = 0x08000000;
const CREATE_SUSPENDED = 0x4;
const STARTF_USESTDHANDLES = 0x100;
const DUPLICATE_SAME_ACCESS = 2;
const CLOSED_THREAD = -1n;

let native: ReturnType<typeof bindWindowsPathFactsProcess> | undefined;

function bindWindowsPathFactsProcess() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  const startupInfoEx = ffi.struct({
    size: "uint32_t", reserved: "uintptr_t", desktop: "uintptr_t", title: "uintptr_t",
    dimensions: ffi.array("uint32_t", 7), flags: "uint32_t", show: "uint16_t", extraSize: "uint16_t", extra: "uintptr_t",
    input: "intptr_t", output: "intptr_t", error: "intptr_t", attributes: "void *",
  });
  const jobLimits = ffi.struct({
    processTime: "int64_t", jobTime: "int64_t", flags: "uint32_t",
    minSet: "size_t", maxSet: "size_t", active: "uint32_t", affinity: "uintptr_t",
    priority: "uint32_t", scheduling: "uint32_t", io: ffi.array("uint64_t", 6),
    memory: ffi.array("size_t", 4),
  });
  return {
    ffi, startupInfoEx, jobLimits,
    createJob: kernel.func("intptr_t __stdcall CreateJobObjectW(void *, void *)"),
    setJob: kernel.func("int __stdcall SetInformationJobObject(intptr_t, int, const void *, uint32_t)"),
    terminate: kernel.func("int __stdcall TerminateJobObject(intptr_t, uint32_t)"),
    terminateProcess: kernel.func("int __stdcall TerminateProcess(intptr_t, uint32_t)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
    createPipe: kernel.func("int __stdcall CreatePipe(_Out_ intptr_t *, _Out_ intptr_t *, void *, uint32_t)"),
    openFile: kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)"),
    currentProcess: kernel.func("intptr_t __stdcall GetCurrentProcess()"),
    currentThread: kernel.func("intptr_t __stdcall GetCurrentThread()"),
    duplicate: kernel.func("int __stdcall DuplicateHandle(intptr_t, intptr_t, intptr_t, _Out_ intptr_t *, uint32_t, int, uint32_t)"),
    cancel: kernel.func("int __stdcall CancelSynchronousIo(intptr_t)"),
    init: kernel.func("int __stdcall InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, void *)"),
    attribute: kernel.func("int __stdcall UpdateProcThreadAttribute(void *, uint32_t, uintptr_t, void *, size_t, void *, void *)"),
    free: kernel.func("void __stdcall DeleteProcThreadAttributeList(void *)"),
    create: kernel.func("int __stdcall CreateProcessW(str16, void *, void *, void *, int, uint32_t, void *, void *, void *, void *)"),
    read: kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)"),
    write: kernel.func("int __stdcall WriteFile(intptr_t, const void *, uint32_t, void *, void *)"),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
    exitCode: kernel.func("int __stdcall GetExitCodeProcess(intptr_t, void *)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

function getNative() {
  native ??= bindWindowsPathFactsProcess();
  return native;
}

/** The host creates the verified helper inside its unnamed job and retains all parent handles. */
export function startWindowsBootPathFactsProcess(executable: string, onCleanupFailure: (error: Error) => void): {
  handles: WindowsBootPathFactsHandles; terminate(): void; close(): void;
} {
  const api = getNative();
  const fail = (step: string) => windowsPathKindHelperUnavailable(`Windows path facts helper startup failed (${step}, Windows error ${api.lastError()})`);
  const job = api.createJob(null, null) as Handle;
  if (!job) throw fail("job creation");
  const parents: Handle[] = [];
  const children: Handle[] = [];
  let stagingProcess: Handle | undefined;
  let started = false;
  const pipe = (childIndex: 0 | 1): Handle => {
    const read: [Handle] = [0];
    const write: [Handle] = [0];
    if (!api.createPipe(read, write, null, PIPE_CHUNK_BYTES)) throw fail("pipe creation");
    const [child, parent] = childIndex === 0 ? [read[0], write[0]] : [write[0], read[0]];
    children.push(child);
    parents.push(parent);
    return parent;
  };
  const command = () => Buffer.from(`${windowsCommandLine(executable, ["--boot-path-facts"])}\0`, "utf16le");
  const launch = (parent?: Handle, streams?: readonly Handle[]): Handle => {
    const entries: [number, readonly Handle[]][] = [[PROC_THREAD_ATTRIBUTE_JOB_LIST, [job]]];
    if (parent !== undefined && streams) {
      entries.push([PROC_THREAD_ATTRIBUTE_PARENT_PROCESS, [parent]], [PROC_THREAD_ATTRIBUTE_HANDLE_LIST, streams]);
    }
    const bytes = Buffer.alloc(8);
    api.init(null, entries.length, 0, bytes);
    const length = Number(bytes.readBigUInt64LE());
    if (length === 0) throw fail("attribute sizing");
    const storage = Buffer.alloc(length);
    if (!api.init(storage, entries.length, 0, bytes)) throw fail("attribute initialization");
    const values = entries.map(([attribute, handles]) => {
      const buffer = Buffer.alloc(handles.length * 8);
      for (const [index, handle] of handles.entries()) buffer.writeBigInt64LE(BigInt(handle), index * 8);
      return { attribute, buffer };
    });
    const info = Buffer.alloc(24);
    try {
      for (const { attribute, buffer } of values) {
        if (!api.attribute(storage, 0, attribute, buffer, buffer.length, null, null)) throw fail("process attributes");
      }
      const startup = Buffer.alloc(api.ffi.sizeof(api.startupInfoEx));
      api.ffi.encode(startup, api.startupInfoEx, {
        size: startup.length, flags: streams ? STARTF_USESTDHANDLES : 0,
        input: streams?.[0] ?? 0, output: streams?.[1] ?? 0, error: streams?.[2] ?? 0, attributes: storage,
      });
      const flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | (streams ? 0 : CREATE_SUSPENDED);
      if (!api.create(executable, command(), null, null, streams ? 1 : 0, flags, null, null, startup, info)) {
        throw fail("creation in job");
      }
    } finally {
      api.free(storage);
      // Attribute values belong to the caller and must remain alive through Delete.
      for (const { buffer } of values) buffer.fill(0);
    }
    api.close(info.readBigInt64LE(8));
    return info.readBigInt64LE();
  };
  try {
    const limits = Buffer.alloc(api.ffi.sizeof(api.jobLimits));
    limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, api.ffi.offsetof(api.jobLimits, "flags"));
    if (!api.setJob(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, limits.length)) throw fail("job configuration");
    const input = pipe(0);
    const output = pipe(1);
    const error = api.openFile("NUL", 0x40000000, 3, null, 3, 0, 0) as Handle;
    if (error === -1 || error === -1n) throw fail("diagnostic handle");
    children.push(error);
    // Only the suspended copy has inheritable handles. Both copies are created
    // from the same locked image and the staging copy never executes.
    const staging = launch();
    stagingProcess = staging;
    const self = api.currentProcess();
    const inherited = children.map(handle => {
      const duplicate: [Handle] = [0];
      if (!api.duplicate(self, handle, staging, duplicate, 0, 1, DUPLICATE_SAME_ACCESS)) throw fail("pipe staging");
      return duplicate[0];
    });
    const process = launch(staging, inherited);
    parents.push(process);
    if (!api.terminateProcess(staging, 1) && api.wait(staging, 0) !== WAIT_OBJECT_0) throw fail("pipe staging teardown");
    started = true;
    return {
      handles: { input, output, process },
      terminate() {
        let failure: Error | undefined;
        try {
          if (!api.terminate(job, 1)) {
            const status = api.lastError();
            if (api.wait(process, 0) !== WAIT_OBJECT_0) {
              failure = windowsPathKindHelperUnavailable(`Windows path facts helper could not be stopped (Windows error ${status})`);
            }
          }
        } finally {
          if (!api.close(job)) failure ??= windowsPathKindHelperUnavailable(`Windows path facts helper job could not be closed (Windows error ${api.lastError()})`);
        }
        if (failure) throw failure;
      },
      close() { for (const handle of parents) api.close(handle); },
    };
  } finally {
    if (stagingProcess !== undefined) api.close(stagingProcess);
    for (const handle of children) api.close(handle);
    if (!started) {
      if (!api.close(job)) onCleanupFailure(windowsPathKindHelperUnavailable(`Windows path facts helper job could not be closed (Windows error ${api.lastError()})`));
      for (const handle of parents) api.close(handle);
    }
  }
}

/** Stops publication and takes ownership of the worker's native thread handle. */
export function takeWindowsBootPathFactsThread(slot: BigInt64Array): bigint {
  return Atomics.exchange(slot, 0, CLOSED_THREAD);
}

export function cancelWindowsBootPathFactsIo(thread: bigint): boolean {
  const api = getNative();
  if (api.cancel(thread)) return true;
  const error = api.lastError();
  if (error === ERROR_NOT_FOUND) return false;
  throw windowsPathKindHelperUnavailable(`Windows path facts worker I/O could not be canceled (Windows error ${error})`);
}

export function closeWindowsBootPathFactsThread(thread: bigint): void {
  getNative().close(thread);
}

/** The worker borrows pipes and the process handle. It never owns the job. */
export function windowsBootPathFactsPipe(handles: WindowsBootPathFactsHandles, state: Int32Array, closed: number, slot: BigInt64Array) {
  const api = getNative();
  const self = api.currentProcess();
  const thread: [Handle] = [0];
  if (!api.duplicate(self, api.currentThread(), self, thread, 0, 0, DUPLICATE_SAME_ACCESS)) {
    throw new Error("Could not register the Windows path facts worker thread");
  }
  if (Atomics.compareExchange(slot, 0, 0n, BigInt(thread[0])) !== 0n) {
    api.close(thread[0]);
    throw new Error("Windows path facts session closed");
  }
  const checkOpen = () => {
    if (Atomics.load(state, 0) === closed) throw new Error("Windows path facts session closed");
  };
  const count = Buffer.alloc(4);
  const readBuffer = Buffer.alloc(PIPE_CHUNK_BYTES);
  const pipeResult = (ok: number) => {
    if (ok) return count.readUInt32LE();
    if (BROKEN_PIPE_ERRORS.includes(api.lastError())) return 0;
    throw new Error("Windows path facts pipe failed");
  };
  return {
    read(limit = PIPE_CHUNK_BYTES): Buffer {
      checkOpen();
      const size = pipeResult(api.read(handles.output, readBuffer, limit, count, null));
      return Buffer.from(readBuffer.subarray(0, size));
    },
    write(frame: Uint8Array): boolean {
      checkOpen();
      return pipeResult(api.write(handles.input, frame, frame.length, count, null)) === frame.length;
    },
    exitStatus(): number {
      const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
      let status = api.wait(handles.process, 0);
      while (status === WAIT_TIMEOUT) {
        checkOpen();
        if (performance.now() >= deadline) throw Object.assign(new Error("Windows path facts helper did not exit"), { code: "ETIMEDOUT" });
        Atomics.wait(state, 0, Atomics.load(state, 0), 1);
        status = api.wait(handles.process, 0);
      }
      if (status !== WAIT_OBJECT_0 || !api.exitCode(handles.process, count)) throw new Error("Could not inspect the Windows path facts helper exit");
      return count.readUInt32LE();
    },
  };
}
