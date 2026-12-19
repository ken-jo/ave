import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type * as Ffi from "koffi";
import { windowsPathKindHelperUnavailable } from "./windows-path-kind-errors.js";
import { windowsCommandLine } from "./windows-command-line.js";

type Handle = number | bigint;

export interface WindowsBootPathFactsHandles {
  readonly input: Handle;
  readonly output: Handle;
  readonly process: Handle;
  readonly stopEvent: Handle;
  readonly ioEvent: Handle;
}

const PIPE_CHUNK_BYTES = 64 * 1024;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const BROKEN_PIPE_ERRORS = [109, 232];
const ERROR_IO_INCOMPLETE = 996;
const ERROR_IO_PENDING = 997;
const INFINITE = 0xffffffff;
const FILE_FLAG_OVERLAPPED = 0x40000000;
const FILE_FLAG_FIRST_PIPE_INSTANCE = 0x80000;
const PIPE_REJECT_REMOTE_CLIENTS = 8;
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
    createPipe: kernel.func("intptr_t __stdcall CreateNamedPipeW(str16, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, void *)"),
    clientPid: kernel.func("int __stdcall GetNamedPipeClientProcessId(intptr_t, void *)"),
    openFile: kernel.func("intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)"),
    currentProcess: kernel.func("intptr_t __stdcall GetCurrentProcess()"),
    duplicate: kernel.func("int __stdcall DuplicateHandle(intptr_t, intptr_t, intptr_t, _Out_ intptr_t *, uint32_t, int, uint32_t)"),
    createEvent: kernel.func("intptr_t __stdcall CreateEventW(void *, int, int, void *)"),
    signal: kernel.func("int __stdcall SetEvent(intptr_t)"),
    cancel: kernel.func("int __stdcall CancelIoEx(intptr_t, void *)"),
    result: kernel.func("int __stdcall GetOverlappedResult(intptr_t, void *, void *, int)"),
    init: kernel.func("int __stdcall InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, void *)"),
    attribute: kernel.func("int __stdcall UpdateProcThreadAttribute(void *, uint32_t, uintptr_t, void *, size_t, void *, void *)"),
    free: kernel.func("void __stdcall DeleteProcThreadAttributeList(void *)"),
    create: kernel.func("int __stdcall CreateProcessW(str16, void *, void *, void *, int, uint32_t, void *, void *, void *, void *)"),
    peek: kernel.func("int __stdcall PeekNamedPipe(intptr_t, void *, uint32_t, void *, void *, void *)"),
    read: kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)"),
    write: kernel.func("int __stdcall WriteFile(intptr_t, const void *, uint32_t, void *, void *)"),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
    waitAny: kernel.func("uint32_t __stdcall WaitForMultipleObjects(uint32_t, const void *, int, uint32_t)"),
    exitCode: kernel.func("int __stdcall GetExitCodeProcess(intptr_t, void *)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

function getNative() {
  native ??= bindWindowsPathFactsProcess();
  return native;
}

function handleBuffer(handles: readonly Handle[]): Buffer {
  const buffer = Buffer.alloc(handles.length * 8);
  for (const [index, handle] of handles.entries()) buffer.writeBigInt64LE(BigInt(handle), index * 8);
  return buffer;
}

function timeoutUntil(deadline: number): number {
  return Math.max(0, Math.floor(deadline - performance.now()));
}

function invalidFile(handle: Handle): boolean {
  return handle === -1 || handle === -1n;
}

export interface WindowsBootPathFactsProcess {
  handles: WindowsBootPathFactsHandles;
  retirement: WindowsBootPathFactsRetirement;
  signalStop(): void;
  terminate(closedHandles?: Int32Array): void;
  exited(deadline: number, closedHandles?: Int32Array): boolean;
  close(closedHandles?: Int32Array): void;
}

export interface WindowsBootPathFactsRetirement {
  readonly job: Handle;
  readonly parents: readonly Handle[];
  readonly processes: readonly Handle[];
}

export function windowsBootPathFactsProcess(handles: WindowsBootPathFactsHandles,
  retirement: WindowsBootPathFactsRetirement): WindowsBootPathFactsProcess {
  const api = getNative();
  const { job, parents, processes } = retirement;
  const fail = (step: string) => windowsPathKindHelperUnavailable(`Windows path facts helper startup failed (${step}, Windows error ${api.lastError()})`);
  // The job closes first. The remaining handles close only after all processes exit.
  const exited = (until: number, closedHandles?: Int32Array) =>
    (closedHandles !== undefined && Atomics.load(closedHandles, 0) > 1)
    || processes.every(process => api.wait(process, timeoutUntil(until)) === WAIT_OBJECT_0);
  return {
    handles,
    retirement,
    signalStop() {
      if (!api.signal(handles.stopEvent)) throw fail("stop event");
    },
    terminate(closedHandles) {
      if (closedHandles && Atomics.load(closedHandles, 0) > 0) return;
      let failure: Error | undefined;
      try {
        if (!api.terminate(job, 1)) {
          const status = api.lastError();
          if (!exited(0)) {
            failure = windowsPathKindHelperUnavailable(`Windows path facts helper could not be stopped (Windows error ${status})`);
          }
        }
      } finally {
        if (!api.close(job)) failure ??= windowsPathKindHelperUnavailable(`Windows path facts helper job could not be closed (Windows error ${api.lastError()})`);
        else if (closedHandles) Atomics.store(closedHandles, 0, 1);
      }
      if (failure) throw failure;
    },
    exited,
    close(closedHandles) {
      if (closedHandles && Atomics.load(closedHandles, 0) === 0) {
        if (!api.close(job)) throw fail("job teardown");
        Atomics.store(closedHandles, 0, 1);
      }
      const handles = [...parents, ...processes];
      const first = closedHandles ? Math.max(0, Atomics.load(closedHandles, 0) - 1) : 0;
      for (let index = first; index < handles.length; index++) {
        if (api.close(handles[index])) {
          if (closedHandles) Atomics.store(closedHandles, 0, index + 2);
        } else if (closedHandles) {
          throw fail("handle teardown");
        }
      }
    },
  };
}

/** The host creates the verified helper inside its unnamed job and retains all parent handles. */
export function startWindowsBootPathFactsProcess(executable: string, deadline: number,
  onCleanupFailure: (error: Error) => void, confirmExit = true, mode: "facts" | "drive" = "facts"): WindowsBootPathFactsProcess | undefined {
  let api: ReturnType<typeof getNative>;
  try {
    api = getNative();
  } catch {
    return undefined;
  }
  const fail = (step: string) => windowsPathKindHelperUnavailable(`Windows path facts helper startup failed (${step}, Windows error ${api.lastError()})`);
  const job = api.createJob(null, null) as Handle;
  if (!job) return undefined;
  const parents: Handle[] = [];
  const children: Handle[] = [];
  const processes: Handle[] = [];
  let started = false;
  const exited = (until: number) => processes.every(process => api.wait(process, timeoutUntil(until)) === WAIT_OBJECT_0);
  const pipe = (hostWrites: boolean): Handle => {
    // Only the host opens the local, single-instance pipe. The helper receives
    // an already connected handle, and the name never crosses its boundary.
    const name = `\\\\.\\pipe\\ave-boot-${randomUUID()}`;
    const mode = hostWrites ? 2 : 1;
    const parent = api.createPipe(name, mode | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_REJECT_REMOTE_CLIENTS, 1, PIPE_CHUNK_BYTES, PIPE_CHUNK_BYTES, 0, null) as Handle;
    if (invalidFile(parent)) throw fail("pipe creation");
    parents.push(parent);
    const child = api.openFile(name, hostWrites ? 0x80000000 : 0x40000000, 0, null, 3, 0x100000, 0) as Handle;
    if (invalidFile(child)) throw fail("pipe connection");
    children.push(child);
    const pid = Buffer.alloc(4);
    if (!api.clientPid(parent, pid) || pid.readUInt32LE() !== process.pid) throw fail("pipe peer verification");
    return parent;
  };
  const event = (): Handle => {
    const handle = api.createEvent(null, 1, 0, null) as Handle;
    if (!handle) throw fail("event creation");
    parents.push(handle);
    return handle;
  };
  const command = () => Buffer.from(`${windowsCommandLine(executable, [mode === "drive" ? "--drive-session" : "--boot-path-facts"])}\0`, "utf16le");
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
    const values = entries.map(([attribute, handles]) => ({ attribute, buffer: handleBuffer(handles) }));
    const info = Buffer.alloc(24);
    if (!api.init(storage, entries.length, 0, bytes)) throw fail("attribute initialization");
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
    const input = pipe(true);
    const output = pipe(false);
    const stopEvent = event();
    const ioEvent = event();
    const error = api.openFile("NUL", 0x40000000, 3, null, 3, 0, 0) as Handle;
    if (invalidFile(error)) throw fail("diagnostic handle");
    children.push(error);
    // Only the suspended copy has inheritable handles. Both copies are created
    // from the same locked image and the staging copy never executes.
    const staging = launch();
    processes.push(staging);
    const self = api.currentProcess();
    const inherited = children.map(handle => {
      const duplicate: [Handle] = [0];
      if (!api.duplicate(self, handle, staging, duplicate, 0, 1, DUPLICATE_SAME_ACCESS)) throw fail("pipe staging");
      return duplicate[0];
    });
    const process = launch(staging, inherited);
    processes.push(process);
    if (!api.terminateProcess(staging, 1) && api.wait(staging, 0) !== WAIT_OBJECT_0) throw fail("pipe staging teardown");
    started = true;
    return windowsBootPathFactsProcess({ input, output, process, stopEvent, ioEvent }, { job, parents, processes });
  } catch {
    const closed = api.close(job);
    // The kill-on-close job owns all started processes. With no worker
    // borrowing handles, runtime replay can proceed without an exit wait.
    if (!closed || (confirmExit && !exited(deadline))) {
      const failure = windowsPathKindHelperUnavailable("Windows path facts helper startup teardown could not be confirmed");
      onCleanupFailure(failure);
      throw failure;
    }
    return undefined;
  } finally {
    for (const handle of children) api.close(handle);
    if (!started) for (const handle of [...parents, ...processes]) api.close(handle);
  }
}

type PipeTransfer = (handle: Handle, buffer: unknown, limit: number, count: null, overlapped: unknown) => number;

interface WindowsBootPathFactsPipeApi {
  readonly ffi: {
    alloc(type: "uint8_t", length: number): unknown;
    free(pointer: unknown): void;
    encode(pointer: unknown, type: "uint8_t", bytes: Uint8Array, length: number): void;
    decode(pointer: unknown, type: "uint8_t", length: number): Uint8Array;
  };
  peek?(handle: Handle, buffer: null, size: number, read: null, available: Buffer, left: null): number;
  readonly read: PipeTransfer;
  readonly write: PipeTransfer;
  wait(handle: Handle, timeout: number): number;
  waitAny(count: number, handles: Buffer, waitAll: number, timeout: number): number;
  cancel(handle: Handle, overlapped: unknown): number;
  result(handle: Handle, overlapped: unknown, count: Buffer, wait: number): number;
  exitCode(handle: Handle, count: Buffer): number;
  lastError(): number;
}

/** The worker borrows every native handle from the host. */
export function windowsBootPathFactsPipe(handles: WindowsBootPathFactsHandles, _apiForTest: WindowsBootPathFactsPipeApi = getNative()) {
  const api = _apiForTest;
  const count = Buffer.alloc(4);
  const overlappedHeader = Buffer.alloc(32);
  overlappedHeader.writeBigInt64LE(BigInt(handles.ioEvent), 24);
  const ioWait = handleBuffer([handles.stopEvent, handles.ioEvent]);
  const exitWait = handleBuffer([handles.stopEvent, handles.process]);
  let drain: Promise<void> | undefined;
  let expiry = Infinity;
  const pipeResult = (ok: number, error: number) => {
    if (ok) return count.readUInt32LE();
    if (BROKEN_PIPE_ERRORS.includes(error)) return 0;
    throw new Error("Windows path facts pipe failed");
  };
  const cancelAndDrain = (handle: Handle, overlapped: unknown, release: () => void): void => {
    // CancelIoEx only requests cancellation. Release the native storage after
    // observing completion without blocking the worker's message loop.
    drain = new Promise(resolve => {
      const complete = () => {
        if (!api.result(handle, overlapped, count, 0) && api.lastError() === ERROR_IO_INCOMPLETE) {
          setImmediate(complete);
        } else {
          release();
          resolve();
        }
      };
      queueMicrotask(complete);
    });
    try {
      api.cancel(handle, overlapped);
    } catch {
      // The host stops the helper independently. Keep polling for completion.
    }
  };
  const transfer = <T>(io: PipeTransfer, handle: Handle, limit: number,
    finish: (bytes: unknown, size: number) => T, frame?: Uint8Array): T => {
    if (drain || api.wait(handles.stopEvent, 0) !== WAIT_TIMEOUT) throw new Error("Windows path facts session closed");
    const { ffi } = api;
    const overlapped = ffi.alloc("uint8_t", overlappedHeader.length);
    let buffer: unknown;
    let pending = false;
    const release = () => {
      if (buffer !== undefined) ffi.free(buffer);
      ffi.free(overlapped);
    };
    try {
      buffer = ffi.alloc("uint8_t", Math.max(1, limit));
      ffi.encode(overlapped, "uint8_t", overlappedHeader, overlappedHeader.length);
      if (frame?.length) ffi.encode(buffer, "uint8_t", frame, frame.length);
      if (!io(handle, buffer, limit, null, overlapped)) {
        const error = api.lastError();
        if (error !== ERROR_IO_PENDING) return finish(buffer, pipeResult(0, error));
        pending = true;
        if (api.waitAny(2, ioWait, 0, expiry === Infinity ? INFINITE : timeoutUntil(expiry)) !== WAIT_OBJECT_0 + 1) throw new Error("Windows path facts pipe interrupted");
      }
      const ok = api.result(handle, overlapped, count, 0);
      const error = ok ? 0 : api.lastError();
      pending = error === ERROR_IO_INCOMPLETE;
      if (pending) throw new Error("Windows path facts pipe interrupted");
      return finish(buffer, pipeResult(ok, error));
    } finally {
      if (pending) cancelAndDrain(handle, overlapped, release);
      else release();
    }
  };
  return {
    drained: () => drain,
    setExpiry(deadline: number) { expiry = deadline; },
    read(limit = PIPE_CHUNK_BYTES): Buffer {
      return transfer(api.read, handles.output, limit,
        (buffer, size) => size ? Buffer.from(api.ffi.decode(buffer, "uint8_t", size)) : Buffer.alloc(0));
    },
    hasPendingOutput(): boolean {
      if (!api.peek?.(handles.output, null, 0, null, count, null)) throw new Error("Windows path facts pipe peek failed");
      return count.readUInt32LE() > 0;
    },
    write(frame: Uint8Array): boolean {
      return transfer(api.write, handles.input, frame.length, (_buffer, size) => size === frame.length, frame);
    },
    exitStatus(deadline: number): number {
      const status = api.waitAny(2, exitWait, 0, timeoutUntil(deadline));
      if (status === WAIT_TIMEOUT) throw Object.assign(new Error("Windows path facts helper did not exit"), { code: "ETIMEDOUT" });
      if (status !== WAIT_OBJECT_0 + 1 || !api.exitCode(handles.process, count)) throw new Error("Could not inspect the Windows path facts helper exit");
      return count.readUInt32LE();
    },
  };
}
