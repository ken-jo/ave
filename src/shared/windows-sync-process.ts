import { createRequire } from "node:module";
import type { SpawnSyncReturns } from "node:child_process";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Ffi from "koffi";
import { windowsCommandLine } from "./windows-command-line.js";

type Handle = number | bigint;

export interface WindowsSyncProcessOptions {
  /** Written to the child's input, which then ends. Without it the child reads an ended input. */
  readonly input?: string | Uint8Array;
  /** Covers the start, the input, both outputs and the child's end. Without it the call waits for the child. */
  readonly timeout?: number;
  /** Largest size of each output; one byte more ends the child. As in Node, the result then holds more than this size. Node's default. */
  readonly maxBuffer?: number;
  /** The child's error output is read and dropped, and has no size limit. */
  readonly ignoreStderr?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string | URL;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const PIPE_BYTES = 256 * 1024;
const WRITE_BYTES = 32 * 1024;
/** How long one wait for the child's end lasts before the pipes are served again. The end itself wakes the wait at once. */
const PIPE_POLL_MS = 1;
const IDLE_POLL_MS = 10;
/** An ended child leaves at once; a longer end is not waited for, and the closed job still ends it. */
const KILL_WAIT_MS = 2_000;
const WAIT_OBJECT_0 = 0;
const HANDLE_FLAG_INHERIT = 1;
const PIPE_NOWAIT = 1;
/** The child ends with its job, but programs that it starts leave the job, as with Node: git's file monitor outlives its git. */
const JOB_LIMITS = 0x2000 | 0x1000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000d;
const EXTENDED_STARTUPINFO_PRESENT = 0x80000;
const CREATE_NO_WINDOW = 0x08000000;
const CREATE_UNICODE_ENVIRONMENT = 0x400;
const STARTF_USESTDHANDLES = 0x100;

/** Win32 start errors that Node names; every other one is UNKNOWN, as there. */
const START_ERRORS: Readonly<Record<number, string>> = { 2: "ENOENT", 3: "ENOENT", 5: "EACCES", 32: "EBUSY", 206: "ENAMETOOLONG", 267: "ENOENT" };
/** libuv gives a child with an environment of its own these values of the parent unless the caller names them. */
const REQUIRED_ENVIRONMENT = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];

let native: ReturnType<typeof bindNative> | undefined;

function bindNative() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi: typeof Ffi = requireNative("koffi");
  const kernel = ffi.load("kernel32.dll");
  return {
    ffi,
    startupInfoEx: ffi.struct({
      size: "uint32_t", reserved: "uintptr_t", desktop: "uintptr_t", title: "uintptr_t",
      dimensions: ffi.array("uint32_t", 7), flags: "uint32_t", show: "uint16_t", extraSize: "uint16_t", extra: "uintptr_t",
      input: "intptr_t", output: "intptr_t", error: "intptr_t", attributes: "void *",
    }),
    jobLimits: ffi.struct({
      processTime: "int64_t", jobTime: "int64_t", flags: "uint32_t",
      minSet: "size_t", maxSet: "size_t", active: "uint32_t", affinity: "uintptr_t",
      priority: "uint32_t", scheduling: "uint32_t", io: ffi.array("uint64_t", 6), memory: ffi.array("size_t", 4),
    }),
    createJob: kernel.func("intptr_t __stdcall CreateJobObjectW(void *, void *)"),
    setJob: kernel.func("int __stdcall SetInformationJobObject(intptr_t, int, const void *, uint32_t)"),
    createPipe: kernel.func("int __stdcall CreatePipe(void *, void *, void *, uint32_t)"),
    setHandle: kernel.func("int __stdcall SetHandleInformation(intptr_t, uint32_t, uint32_t)"),
    setPipe: kernel.func("int __stdcall SetNamedPipeHandleState(intptr_t, void *, void *, void *)"),
    init: kernel.func("int __stdcall InitializeProcThreadAttributeList(void *, uint32_t, uint32_t, void *)"),
    attribute: kernel.func("int __stdcall UpdateProcThreadAttribute(void *, uint32_t, uintptr_t, void *, size_t, void *, void *)"),
    free: kernel.func("void __stdcall DeleteProcThreadAttributeList(void *)"),
    create: kernel.func("int __stdcall CreateProcessW(str16, void *, void *, void *, int, uint32_t, void *, str16, void *, void *)"),
    peek: kernel.func("int __stdcall PeekNamedPipe(intptr_t, void *, uint32_t, void *, void *, void *)"),
    read: kernel.func("int __stdcall ReadFile(intptr_t, void *, uint32_t, void *, void *)"),
    write: kernel.func("int __stdcall WriteFile(intptr_t, const void *, uint32_t, void *, void *)"),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
    exitCode: kernel.func("int __stdcall GetExitCodeProcess(intptr_t, void *)"),
    terminate: kernel.func("int __stdcall TerminateJobObject(intptr_t, uint32_t)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
  };
}

function environmentBlock(env: NodeJS.ProcessEnv): Buffer {
  const values = new Map<string, string>();
  const named = new Set<string>();
  // Windows names ignore case. As in Node, the first spelling in sorted order decides, even when it has no value.
  for (const name of Object.keys(env).sort()) {
    const upper = name.toUpperCase(), value = env[name];
    if (named.has(upper)) continue;
    named.add(upper);
    if (value !== undefined) values.set(upper, `${name}=${value}`);
  }
  for (const name of REQUIRED_ENVIRONMENT) {
    const value = process.env[name];
    if (value !== undefined && !values.has(name)) values.set(name, `${name}=${value}`);
  }
  const lines = [...values].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, line]) => line);
  if (lines.some(line => line.includes("\0"))) throw new TypeError("A child environment value must not contain a null character");
  return Buffer.from(`${lines.join("\0")}\0\0`, "utf16le");
}

/**
 * `spawnSync` for Windows without Node's process code: the calling thread itself waits for the child.
 *
 * Node learns of a child's end through the one wait thread of the process. When a program reads Ave's window through Windows
 * accessibility, that thread can be waiting for the UI thread, and a UI thread inside `spawnSync` then waits for it for good; the time
 * limit does not end that either. Here the wait names the child itself, so nothing else has to run.
 *
 * The child gets exactly its three standard handles. It lives in a job that ends with this call. Results are those of `spawnSync`
 * with piped output and `windowsHide`. A missing native library is a failed start; there is no way back to `spawnSync`.
 */
export function spawnWindowsSync(file: string, args: readonly string[], options: WindowsSyncProcessOptions = {}): SpawnSyncReturns<Buffer> {
  const started = performance.now();
  const { timeout, maxBuffer = DEFAULT_MAX_BUFFER } = options;
  const result = (code: string | undefined, pid = 0, out: readonly Buffer[] = [], err: readonly Buffer[] = [],
    signal: NodeJS.Signals | null = null, status: number | null = null): SpawnSyncReturns<Buffer> => {
    // Node's type says otherwise, but it has no outputs at all for a child that never started.
    const [stdout, stderr] = (pid === 0 ? [null, null] : [Buffer.concat(out), Buffer.concat(err)]) as [Buffer, Buffer];
    return { pid, status, signal, stdout, stderr, output: [null, stdout, stderr], ...(code !== undefined && {
      error: Object.assign(new Error(`spawnSync ${file} ${code}`), { code, syscall: `spawnSync ${file}`, path: file, spawnargs: [...args] }),
    }) };
  };
  // Windows would end the command line there and start the child with other arguments; Node throws, too.
  if ([file, ...args, String(options.cwd ?? "")].some(text => text.includes("\0"))) throw new TypeError("A child's program, arguments and folder must not contain a null character");
  // Nothing is looked up on PATH, and Node starts no batch file without a shell.
  if (!win32.isAbsolute(file)) return result("ENOENT");
  if (/\.(?:bat|cmd)[ .]*$/iu.test(file)) return result("EINVAL");
  let api: ReturnType<typeof bindNative>;
  try {
    api = native ??= bindNative();
  } catch {
    return result("ENOSYS");
  }
  const open = new Set<Handle>();
  const closeHandle = (handle: Handle): void => { if (open.delete(handle)) api.close(handle); };
  const pipe = (childReads: boolean): { ours: Handle; theirs: Handle } => {
    const read = Buffer.alloc(8), write = Buffer.alloc(8);
    if (!api.createPipe(read, write, null, PIPE_BYTES)) throw new Error("pipe");
    const [reader, writer] = [read.readBigInt64LE(), write.readBigInt64LE()];
    open.add(reader).add(writer);
    const [ours, theirs] = childReads ? [writer, reader] : [reader, writer];
    if (!api.setHandle(theirs, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) throw new Error("pipe inheritance");
    return { ours, theirs };
  };
  try {
    const job = api.createJob(null, null) as Handle;
    if (!job) return result("UNKNOWN");
    open.add(job);
    const limits = Buffer.alloc(api.ffi.sizeof(api.jobLimits));
    limits.writeUInt32LE(JOB_LIMITS, api.ffi.offsetof(api.jobLimits, "flags"));
    if (!api.setJob(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, limits.length)) return result("UNKNOWN");
    const stdin = pipe(true), stdout = pipe(false), stderr = pipe(false);
    const mode = Buffer.alloc(4);
    mode.writeUInt32LE(PIPE_NOWAIT);
    if (!api.setPipe(stdin.ours, mode, null, null)) return result("UNKNOWN");

    const child = start(api, file, args, options, job, [stdin.theirs, stdout.theirs, stderr.theirs]);
    if ("code" in child) return result(child.code);
    open.add(child.process);
    for (const { theirs } of [stdin, stdout, stderr]) closeHandle(theirs);

    const count = Buffer.alloc(4), available = Buffer.alloc(4);
    let input = typeof options.input === "string" ? Buffer.from(options.input) : options.input ?? Buffer.alloc(0);
    const feed = (): void => {
      if (!open.has(stdin.ours)) return;
      while (input.length > 0) {
        // Without enough room for all of it the pipe takes nothing and reports no error, so each write is far smaller than the pipe. A
        // child that no longer reads breaks the pipe.
        if (!api.write(stdin.ours, input, Math.min(input.length, WRITE_BYTES), count, null)) break;
        if (count.readUInt32LE() === 0) return;
        input = input.subarray(count.readUInt32LE());
      }
      closeHandle(stdin.ours);
    };
    const output = (ours: Handle, dropped = false) => ({ ours, dropped, chunks: [] as Buffer[], length: 0 });
    const out = output(stdout.ours), err = output(stderr.ours, options.ignoreStderr);
    const outputs = [out, err];
    /** Take what has arrived; the count is asked first, so a read never waits. */
    const drain = (): "more" | "idle" | "overflow" => {
      let state: "more" | "idle" = "idle";
      for (const output of outputs) {
        if (!api.peek(output.ours, null, 0, null, available, null) || available.readUInt32LE() === 0) continue;
        const chunk = Buffer.allocUnsafe(Math.min(available.readUInt32LE(), output.dropped ? PIPE_BYTES : maxBuffer - output.length + 1));
        if (!api.read(output.ours, chunk, chunk.length, count, null)) continue;
        // Not "more": a grandchild that keeps writing here must not hold up the end.
        if (output.dropped) continue;
        state = "more";
        const bytes = chunk.subarray(0, count.readUInt32LE());
        output.chunks.push(bytes);
        output.length += bytes.length;
        if (output.length > maxBuffer) return "overflow";
      }
      return state;
    };
    const end = (code: string): SpawnSyncReturns<Buffer> => {
      api.terminate(job, 1);
      api.wait(child.process, KILL_WAIT_MS);
      return result(code, child.pid, out.chunks, err.chunks, "SIGTERM");
    };
    for (;;) {
      feed();
      const state = drain();
      if (state === "overflow") return end("ENOBUFS");
      const left = timeout === undefined || timeout === 0 ? Infinity : timeout - (performance.now() - started);
      const pause = state === "more" ? 0 : open.has(stdin.ours) ? PIPE_POLL_MS : IDLE_POLL_MS;
      if (api.wait(child.process, Math.max(0, Math.min(pause, Math.ceil(left)))) === WAIT_OBJECT_0) break;
      if (left <= 0) return end("ETIMEDOUT");
    }
    // Everything the child wrote is in the pipes now. Their end is not waited for: another process may still hold a copy.
    for (let state = drain(); state !== "idle"; state = drain()) if (state === "overflow") return end("ENOBUFS");
    const code = Buffer.alloc(4);
    if (!api.exitCode(child.process, code)) return result("UNKNOWN", child.pid, out.chunks, err.chunks);
    // As in Node, a child that ended before it took all of its input is an error beside its exit code.
    return result(input.length > 0 ? "EOF" : undefined, child.pid, out.chunks, err.chunks, null, code.readUInt32LE());
  } catch (error) {
    if (error instanceof TypeError) throw error;
    return result("UNKNOWN");
  } finally {
    // The job goes last: closing it ends whatever is left of the child.
    for (const handle of [...open].reverse()) closeHandle(handle);
  }
}

function start(api: ReturnType<typeof bindNative>, file: string, args: readonly string[], options: WindowsSyncProcessOptions, job: Handle,
  streams: readonly Handle[]): { process: Handle; pid: number } | { code: string } {
  const list = (handles: readonly Handle[]): Buffer => {
    const buffer = Buffer.alloc(handles.length * 8);
    for (const [index, handle] of handles.entries()) buffer.writeBigInt64LE(BigInt(handle), index * 8);
    return buffer;
  };
  const size = Buffer.alloc(8);
  api.init(null, 2, 0, size);
  const storage = Buffer.alloc(Number(size.readBigUInt64LE()));
  if (!api.init(storage, 2, 0, size)) return { code: "UNKNOWN" };
  // The attribute list points at these buffers, so they stay referenced until it is freed.
  const jobs = list([job]), handles = list(streams);
  try {
    if (!api.attribute(storage, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, jobs.length, null, null)
      || !api.attribute(storage, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, handles.length, null, null)) return { code: "UNKNOWN" };
    const startup = Buffer.alloc(api.ffi.sizeof(api.startupInfoEx));
    api.ffi.encode(startup, api.startupInfoEx, {
      size: startup.length, flags: STARTF_USESTDHANDLES, input: streams[0], output: streams[1], error: streams[2], attributes: storage,
    });
    const environment = options.env === undefined ? null : environmentBlock(options.env);
    const info = Buffer.alloc(24);
    const created = api.create(file, Buffer.from(`${windowsCommandLine(file, args)}\0`, "utf16le"), null, null, 1,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, environment, options.cwd === undefined ? null : options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd, startup, info);
    if (!created) return { code: START_ERRORS[api.lastError() as number] ?? "UNKNOWN" };
    api.close(info.readBigInt64LE(8));
    return { process: info.readBigInt64LE(0), pid: info.readUInt32LE(16) };
  } finally {
    api.free(storage);
    jobs.fill(0);
    handles.fill(0);
  }
}

/** `execFileSync` on `spawnWindowsSync`: the output, or the error that `execFileSync` throws. */
export function execWindowsSync(file: string, args: readonly string[], options?: WindowsSyncProcessOptions): Buffer {
  const reply = spawnWindowsSync(file, args, options);
  if (!reply.error && reply.status === 0) return reply.stdout;
  const text = reply.stderr?.length > 0 ? `\n${reply.stderr.toString()}` : "";
  throw Object.assign(reply.error ?? new Error(`Command failed: ${[file, ...args].join(" ")}${text}`), reply);
}
