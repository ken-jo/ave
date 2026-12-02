import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import type { Readable } from "node:stream";
import { toUSVString } from "node:util";
import { getHostResources } from "../main/host-resources.js";
import { retainUnterminatedChildProcess, spawnManaged } from "../main/managed-child-processes.js";
import { withWindowsPathKindHelper } from "../main/windows-path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { assertWindowsNativeHost, decodeWindowsNativeReply } from "../shared/windows-native-host.js";
import { MxcImagePathUnverifiedError, MxcProcessContractError } from "./mxc-extension-errors.js";
import { assertMxcHeldReadNamespace, type MxcHeldReadEvidence, type MxcHeldReadOperand, readMxcHeldReadEvidence } from "./mxc-held-read-evidence.js";

const MAX_REQUEST = 1024 * 1024;
const MAX_REPLY = 8 * 1024 * 1024;
const MAX_PATHS = 64;
const WAIT_TIMEOUT = 258;
const LABEL = "mxc:held-read";

const refuse = (): never => { throw new MxcImagePathUnverifiedError(); };
const unconfirmed = (): Error => new MxcProcessContractError("Windows held-read cleanup was not confirmed");

export function encodeMxcHeldReadRequest(operands: readonly MxcHeldReadOperand[], nonce: Buffer): Buffer {
  if (operands.length < 3 || operands.length > MAX_PATHS) return refuse();
  const header = Buffer.alloc(28);
  header.write("AVR1");
  nonce.copy(header, 8);
  header.writeUInt32LE(operands.length, 24);
  let size = 20;
  const records = [header];
  for (const { path, content } of operands) {
    if (!/^[a-z]:\\/iu.test(path) || path.length >= 32768 || path.includes("\0") || toUSVString(path) !== path) return refuse();
    const data = Buffer.from(path);
    size += data.length + 5;
    if (size > MAX_REQUEST) return refuse();
    const prefix = Buffer.alloc(5);
    prefix[0] = Number(content);
    prefix.writeUInt32LE(data.length, 1);
    records.push(prefix, data);
  }
  header.writeUInt32LE(size, 4);
  return Buffer.concat(records, size + 8);
}

function loadHandleApi() {
  const requireNative = typeof require === "function" ? require : createRequire(import.meta.url);
  const ffi = requireNative("koffi") as typeof import("koffi");
  const kernel = ffi.load("kernel32.dll");
  return {
    open: kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)"),
    times: kernel.func("int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)"),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
    duplicate: kernel.func("int __stdcall DuplicateHandle(intptr_t, intptr_t, intptr_t, void *, uint32_t, int, uint32_t)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
    info: kernel.func("int __stdcall GetFileInformationByHandleEx(intptr_t, int, void *, uint32_t)"),
  };
}

let handleApi: ReturnType<typeof loadHandleApi> | undefined;

function authenticate(pid: number) {
  handleApi ??= loadHandleApi();
  const api = handleApi;
  const process = api.open(0x101040, 0, pid);
  if (!process) return refuse();
  const handles = new Map<string, bigint>();
  const isLive = (): boolean => api.wait(process, 0) === WAIT_TIMEOUT;
  const record = (evidence: MxcHeldReadEvidence, initial: boolean): void => {
    const creation = Buffer.alloc(8);
    if (!isLive() || !api.times(process, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))
      || creation.readBigUInt64LE().toString() !== evidence.creationTime) refuse();
    const seen = new Set<string>();
    for (const { rows } of evidence.paths) {
      for (const { handle, facts } of rows) {
        if (handle === null) continue;
        if (seen.has(handle)) refuse();
        seen.add(handle);
        let local = handles.get(handle);
        if (initial) {
          const value = Buffer.alloc(8);
          // Duplicate into this process with the same access and no inheritance.
          if (!api.duplicate(process, BigInt(handle), -1, value, 0, 0, 2)) refuse();
          local = value.readBigInt64LE();
          handles.set(handle, local);
        }
        const id = Buffer.alloc(24);
        const tag = Buffer.alloc(8);
        if (local === undefined || !api.info(local, 18, id, id.length) || !api.info(local, 9, tag, tag.length)
          || facts.volumeSerial !== `0x${id.readBigUInt64LE().toString(16).padStart(16, "0")}`
          || facts.fileId !== `0x${id.subarray(8).reverse().toString("hex")}`
          || facts.attributes !== tag.readUInt32LE() || facts.reparseTag !== tag.readUInt32LE(4)) refuse();
      }
    }
    if (seen.size !== handles.size || !isLive()) refuse();
  };
  const release = (): boolean => {
    let closed = true;
    for (const handle of handles.values()) {
      if (!api.close(handle)) closed = false;
    }
    handles.clear();
    return api.close(process) !== 0 && closed;
  };
  return { isLive, record, release };
}

interface ReplyBuffer {
  readonly changed: EventEmitter;
  readonly chunks: Buffer[];
  available: number;
  ended: boolean;
  invalid: boolean;
}

const replyBuffers = new WeakMap<Readable, ReplyBuffer>();

function bufferReplies(stream: Readable): ReplyBuffer {
  const state = { changed: new EventEmitter(), chunks: [] as Buffer[], available: 0, ended: stream.readableEnded || stream.destroyed, invalid: false };
  const end = () => {
    state.ended = true;
    state.changed.emit("change");
  };
  stream.on("end", end);
  stream.on("close", end);
  stream.on("error", end);
  stream.on("data", (chunk: Buffer) => {
    if (state.invalid) return;
    state.available += chunk.length;
    if (state.available > MAX_REPLY) {
      state.invalid = true;
      state.chunks.length = 0;
    } else {
      state.chunks.push(chunk);
    }
    state.changed.emit("change");
  });
  replyBuffers.set(stream, state);
  return state;
}

export async function readMxcNativeBytes(stream: Readable, size: number, signal: AbortSignal): Promise<Buffer> {
  if (!Number.isInteger(size) || size < 1 || size > MAX_REPLY) return refuse();
  const state = replyBuffers.get(stream) ?? bufferReplies(stream);
  while (!state.invalid && state.available < size && !state.ended) {
    await once(state.changed, "change", { signal });
  }
  signal.throwIfAborted();
  if (state.invalid || state.available < size) return refuse();
  const result = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const chunk = state.chunks[0];
    const count = chunk.copy(result, offset, 0, size - offset);
    if (count === chunk.length) state.chunks.shift();
    else state.chunks[0] = chunk.subarray(count);
    offset += count;
  }
  state.available -= size;
  return result;
}

export interface MxcHeldRead {
  readonly evidence: MxcHeldReadEvidence;
  assertLive(): void;
  recheck(): Promise<MxcHeldReadEvidence>;
  release(): Promise<void>;
}

/** Launch the packaged read-only verifier on private pipes. The process and duplicated handles remain live together. */
export async function openMxcHeldRead(
  image: string,
  cwd: string,
  paths: readonly MxcHeldReadOperand[],
  signal: AbortSignal,
): Promise<MxcHeldRead> {
  assertWindowsNativeHost();
  if (!getHostResources().isPackaged) return refuse();
  signal.throwIfAborted();
  const operands = [{ path: process.execPath, content: false }, { path: image, content: true }, { path: cwd, content: false }, ...paths];
  const nonce = randomBytes(16);
  const frame = encodeMxcHeldReadRequest(operands, nonce);
  const child = withWindowsPathKindHelper(helper => spawnManaged(helper, ["--hold-read-v1"], {
    stdio: ["pipe", "pipe", "ignore"],
  }, { label: LABEL })) as ChildProcessWithoutNullStreams;
  const stopped = new AbortController();
  const onEnded = (): void => stopped.abort(new MxcImagePathUnverifiedError());
  child.on("error", onEnded);
  child.stdin.on("error", onEnded);
  child.stdout.on("error", onEnded);
  child.stdout.on("close", onEnded);
  let handles: ReturnType<typeof authenticate> | undefined;
  let lastVerified: MxcHeldReadEvidence | undefined;
  let disposed: Promise<void> | undefined;
  let busy = false;
  const closeHelper = async (graceful: boolean): Promise<void> => {
    let confirmed = false;
    const deadline = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
    try {
      if (graceful && !busy && handles?.isLive()) {
        child.stdin.end("R");
        const ack = await readMxcNativeBytes(child.stdout, 4, deadline);
        if (ack.readUInt32LE() !== 0) refuse();
        const exit = child.exitCode ?? (await once(child, "exit", { signal: deadline }))[0];
        confirmed = exit === 0;
      } else {
        child.stdin.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) await once(child, "exit", { signal: deadline });
        confirmed = child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
      }
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    signal.removeEventListener("abort", cancel);
    const nativeClosed = handles?.release() ?? true;
    if (!confirmed || !nativeClosed) {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) retainUnterminatedChildProcess(child, LABEL);
      throw unconfirmed();
    }
  };
  const dispose = (graceful: boolean): Promise<void> => {
    disposed ??= closeHelper(graceful);
    return disposed;
  };
  const cancel = (): void => { void dispose(false).catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const assertTransport = (): void => {
    signal.throwIfAborted();
    stopped.signal.throwIfAborted();
    if (disposed !== undefined || !handles?.isLive()) refuse();
  };
  const assertLive = (): void => {
    assertTransport();
    if (lastVerified === undefined) throw new MxcImagePathUnverifiedError();
    handles?.record(lastVerified, false);
  };
  const verify = async (message: Buffer | string, initial: boolean): Promise<MxcHeldReadEvidence> => {
    assertTransport();
    if (busy) return refuse();
    busy = true;
    try {
      const deadline = AbortSignal.any([signal, stopped.signal, AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs)]);
      child.stdin.write(message);
      const header = await readMxcNativeBytes(child.stdout, 4, deadline);
      const size = header.readUInt32LE();
      if (size === 0 || size > MAX_REPLY - 4) return refuse();
      const body = await readMxcNativeBytes(child.stdout, size, deadline);
      const evidence = readMxcHeldReadEvidence(JSON.parse(decodeWindowsNativeReply(body)), nonce.toString("hex"), operands);
      for (let index = 2; index < operands.length; index++) {
        if (index === 2 || operands[index].content) assertMxcHeldReadNamespace(evidence.paths[index]);
      }
      assertTransport();
      handles?.record(evidence, initial);
      lastVerified = evidence;
      return evidence;
    } finally {
      busy = false;
    }
  };
  try {
    if (child.pid === undefined) return refuse();
    handles = authenticate(child.pid);
    const evidence = await verify(frame, true);
    return {
      evidence,
      assertLive,
      recheck: async () => {
        try {
          return await verify("Q", false);
        } catch (error) {
          await dispose(false);
          throw error;
        }
      },
      release: () => dispose(true),
    };
  } catch (error) {
    await dispose(false);
    throw error;
  }
}
