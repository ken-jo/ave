import { setTimeout as delay } from "node:timers/promises";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { windowsCommandLine } from "../shared/windows-command-line.js";
import { createHelperPipe, helperPipeApi } from "./helper-pipe.js";

type Handle = number | bigint;
const PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = 0x20000;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000d;
const CREATE_SUSPENDED = 4;
const CREATE_UNICODE_ENVIRONMENT = 0x400;
const EXTENDED_STARTUPINFO_PRESENT = 0x80000;
const CREATE_NO_WINDOW = 0x08000000;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const WAIT_TIMEOUT = 258;

function bindHelperProcess() {
  const pipes = helperPipeApi();
  const { kernel, ffi } = pipes;
  if (ffi.sizeof("intptr_t") !== 8) throw new Error("Unsupported helper process architecture");
  return {
    ...pipes,
    startup: ffi.struct({
      size: "uint32_t", reserved: "uintptr_t", desktop: "uintptr_t", title: "uintptr_t",
      dimensions: ffi.array("uint32_t", 7), flags: "uint32_t", show: "uint16_t", extraSize: "uint16_t", extra: "void *",
      input: "intptr_t", output: "intptr_t", error: "intptr_t", attributes: "void *",
    }),
    createJob: kernel.func("intptr_t __stdcall CreateJobObjectW(void *, void *)"),
    setJob: kernel.func("int __stdcall SetInformationJobObject(intptr_t, int, const void *, uint32_t)"),
    init: kernel.func("int __stdcall InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, void *)"),
    update: kernel.func("int __stdcall UpdateProcThreadAttribute(void *, uint32_t, uintptr_t, void *, size_t, void *, void *)"),
    dispose: kernel.func("void __stdcall DeleteProcThreadAttributeList(void *)"),
    duplicate: kernel.func("int __stdcall DuplicateHandle(intptr_t, intptr_t, intptr_t, _Out_ intptr_t *, uint32_t, int, uint32_t)"),
    createProcess: kernel.func("int __stdcall CreateProcessW(str16, void *, void *, void *, int, uint32_t, void *, void *, void *, void *)"),
    resume: kernel.func("uint32_t __stdcall ResumeThread(intptr_t)"),
    terminate: kernel.func("int __stdcall TerminateProcess(intptr_t, uint32_t)"),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
    exitCode: kernel.func("int __stdcall GetExitCodeProcess(intptr_t, void *)"),
    read: kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)"),
    write: kernel.func("int __stdcall WriteFile(intptr_t, const void *, uint32_t, void *, void *)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

let native: ReturnType<typeof bindHelperProcess> | undefined;

export function helperProcessApi() {
  native ??= bindHelperProcess();
  return native;
}

function handles(values: Handle[]) {
  const buffer = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => { buffer.writeBigInt64LE(BigInt(value), i * 8); });
  return buffer;
}

function createSuspended(image: string, job: Handle, source?: { parent: bigint; streams: Handle[] }) {
  const api = helperProcessApi();
  const entries: [number, Buffer][] = [[PROC_THREAD_ATTRIBUTE_JOB_LIST, handles([job])]];
  if (source) entries.push([PROC_THREAD_ATTRIBUTE_PARENT_PROCESS, handles([source.parent])],
    [PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles(source.streams)]);
  const bytes = Buffer.alloc(8);
  api.init(null, entries.length, 0, bytes);
  const attributes = Buffer.alloc(Number(bytes.readBigUInt64LE()));
  if (!attributes.length || !api.init(attributes, entries.length, 0, bytes)) throw new Error("Helper process attributes unavailable");
  try {
    for (const [kind, value] of entries) {
      if (!api.update(attributes, 0, kind, value, value.length, null, null)) throw new Error("Helper process attribute rejected");
    }
    const startup = Buffer.alloc(api.ffi.sizeof(api.startup));
    // CRT descriptor block: count, FOPEN | FPIPE per binary descriptor, then handles.
    const extra = source ? Buffer.concat([Buffer.from([4, 0, 0, 0, 9, 9, 9, 9]), handles(source.streams)]) : null;
    api.ffi.encode(startup, api.startup, {
      size: startup.length, extraSize: extra?.length ?? 0, extra, attributes,
    });
    const flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED;
    const command = Buffer.from(`${windowsCommandLine(image, [])}\0`, "utf16le");
    if (!process.env.SystemRoot) throw new Error("Helper system root unavailable");
    const env = Buffer.from(`SystemRoot=${process.env.SystemRoot}\0\0`, "utf16le");
    const info = Buffer.alloc(24);
    const ok = api.createProcess(image, command, null, null, source ? 1 : 0, flags, env, null, startup, info);
    extra?.fill(0);
    if (!ok) throw new Error("Helper process creation failed");
    return { process: info.readBigInt64LE(), thread: info.readBigInt64LE(8), pid: info.readUInt32LE(16) };
  } finally {
    api.dispose(attributes);
    // Attribute buffers must outlive the native list.
    for (const [, value] of entries) value.fill(0);
  }
}

export function startHelperProcess(image: string, _inspectForTest?: (process: bigint) => void) {
  const api = helperProcessApi();
  const job = api.createJob(null, null) as Handle;
  if (!job) throw new Error("Helper launch job unavailable");
  const temporary: Handle[] = [];
  const retained = new Set<Handle>([job]);
  const pending = new Set<bigint>();
  const pipe = (hostWrites: boolean) => {
    const { parent, child } = createHelperPipe(hostWrites);
    retained.add(parent);
    temporary.push(child);
    return parent;
  };
  try {
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on both supported 64-bit targets.
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
    if (!api.setJob(job, 9, limits, limits.length)) throw new Error("Helper launch job configuration failed");
    const input = pipe(true);
    const output = pipe(false);
    pipe(false); // Bounded diagnostics, held apart from the protocol.
    const owner = pipe(true);
    // Never expose inheritable handles in main, even to a concurrent spawn.
    // Only a suspended copy of the locked image holds inheritable duplicates.
    const staging = createSuspended(image, job);
    pending.add(staging.process);
    const clients = temporary.slice();
    temporary.push(staging.process, staging.thread);
    const streams = clients.map(handle => {
      const copy: [Handle] = [0];
      if (!api.duplicate(-1, handle, staging.process, copy, 0, 1, 2)) throw new Error("Helper pipe duplication failed");
      return copy[0];
    });
    const child = createSuspended(image, job, { parent: staging.process, streams });
    pending.add(child.process);
    retained.add(child.process);
    temporary.push(child.thread);
    // Termination is asynchronous. Staging must release its pipe copies before the daemon runs.
    if (!api.terminate(staging.process, 1) || api.wait(staging.process, TOOL_TIMEOUT_POLICY.processTreeKillMs) !== 0) {
      throw new Error("Helper staging teardown failed");
    }
    pending.delete(staging.process);
    _inspectForTest?.(child.process);
    if (api.resume(child.thread) !== 1) throw new Error("Helper daemon resume failed");
    return control(child, retained, { job, input, output, owner });
  } catch (error) {
    for (const process of pending) api.terminate(process, 1);
    if (api.close(job)) retained.delete(job);
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.processTreeKillMs;
    let exited = true;
    for (const process of pending) {
      const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
      if (api.wait(process, remaining) !== 0) exited = false;
    }
    for (const handle of retained) api.close(handle);
    if (!exited) throw new Error("Helper launch cleanup failed", { cause: error });
    throw error;
  } finally {
    for (const handle of temporary) api.close(handle);
  }
}

// Server handles are nonblocking. Only one request may own the pipe pair at a time.
function control(child: { process: bigint; pid: number }, retained: Set<Handle>,
  { job, input, output, owner }: { job: Handle; input: Handle; output: Handle; owner: Handle }) {
  const api = helperProcessApi();
  const count = Buffer.alloc(4);
  let timer: NodeJS.Timeout | undefined;
  let checkExit: () => void;
  const closed = new Promise<number>(resolve => {
    checkExit = () => {
      clearTimeout(timer);
      const status = api.wait(child.process, 0);
      if (status === WAIT_TIMEOUT) {
        timer = setTimeout(checkExit, retained.has(owner) && retained.has(job) ? 250 : 5);
        return;
      }
      const code = status === 0 && api.exitCode(child.process, count) ? count.readUInt32LE() : 1;
      for (const handle of retained) api.close(handle);
      retained.clear();
      resolve(code);
    };
    checkExit();
  });
  const abort = () => {
    if (!retained.has(job) || !retained.has(child.process)) return;
    if (api.close(job)) retained.delete(job);
    else api.terminate(child.process, 1);
    checkExit();
  };
  const closeOwner = () => {
    if (!retained.has(owner)) return;
    if (!api.close(owner)) {
      abort();
      throw new Error("Helper owner close failed");
    }
    retained.delete(owner);
    checkExit();
  };
  const write = (handle: Handle, bytes: Buffer) => {
    if (!retained.has(handle) || !api.write(handle, bytes, bytes.length, count, null) || count.readUInt32LE() !== bytes.length) {
      throw new Error("Helper daemon write failed");
    }
  };
  let pending = Buffer.alloc(0);
  const scratch = Buffer.alloc(64 * 1024);
  const poll = () => {
    if (!pending.includes(10)) {
      if (!retained.has(output)) throw new Error("Helper daemon closed");
      if (!api.read(output, scratch, scratch.length, count, null)) {
        if (api.lastError() === 232) return undefined;
        throw new Error("Helper daemon reply unavailable");
      }
      pending = Buffer.concat([pending, scratch.subarray(0, count.readUInt32LE())]);
    }
    const end = pending.indexOf(10);
    if ((end < 0 ? pending.length : end) > 66_000) throw new Error("Oversized helper daemon reply");
    if (end < 0) return undefined;
    const line = pending.subarray(0, end + 1);
    pending = pending.subarray(end + 1);
    return line;
  };
  return {
    pid: child.pid, closed, closeOwner, abort, poll,
    push(bytes: Buffer) {
      if (!retained.has(input) || !api.write(input, bytes, Math.min(bytes.length, 4096), count, null)) {
        throw new Error("Helper daemon write failed");
      }
      return count.readUInt32LE();
    },
    writeKey: (key: Buffer) => write(owner, key),
    send: (frame: Buffer) => write(input, frame),
    async reply() {
      const deadline = performance.now() + TOOL_TIMEOUT_POLICY.helperDaemonHandshakeMs;
      while (performance.now() < deadline) {
        const line = poll();
        if (line) return line;
        await delay(2);
      }
      throw new Error("Helper daemon reply unavailable");
    },
  };
}
