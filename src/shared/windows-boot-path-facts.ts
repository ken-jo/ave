import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { toUSVString } from "node:util";
import { WindowsPathKindHelperMissingError, windowsPathKindHelperUnavailable } from "../main/windows-path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { openWindowsBootPathFactsJob } from "./windows-boot-path-facts-job.js";

export interface WindowsBootPathFactsRequest {
  readonly id: number;
  readonly frame: Uint8Array;
  readonly maxBytes: number;
}

export type WindowsBootPathFactsFailure =
  | { readonly kind: "missing" | "framing" | "overflow" }
  | { readonly kind: "verifier"; readonly message?: string; readonly code?: string }
  | { readonly kind: "launch"; readonly code: string }
  | { readonly kind: "exit"; readonly status: number | null; readonly signal?: NodeJS.Signals | null };

export type WindowsBootPathFactsResult = { readonly kind: "facts"; readonly bytes: Uint8Array } | WindowsBootPathFactsFailure;
type WindowsBootPathFactsReply = WindowsBootPathFactsResult & { readonly id: number };

// The worker can wake the caller even when an unsolicited reply arrives
// before the worker receives the next request message.
export const WindowsBootPathFactsState = { waiting: 0, replied: 1, closed: -1 } as const;

export interface WindowsBootPathFactsWorkerData {
  readonly port: MessagePort;
  readonly resourcePath: string;
  readonly jobName: string;
  readonly state: Int32Array;
}

function requestFailure(result: WindowsBootPathFactsFailure): Error {
  switch (result.kind) {
    case "missing": return new WindowsPathKindHelperMissingError();
    case "verifier": return result.message === undefined
      ? new Error("Windows path facts helper verification failed")
      : windowsPathKindHelperUnavailable(result.message, result.code);
    case "launch": return Object.assign(new Error("Windows path facts helper spawn failed"), { syscall: "spawn", code: result.code });
    case "exit": return Object.assign(new Error("Windows path facts helper exited"), { status: result.status, signal: result.signal });
    case "overflow": return Object.assign(new Error("Windows path facts helper reply exceeds its limit"), { syscall: "spawn", code: "ENOBUFS" });
    case "framing": return new Error("Invalid Windows path facts response");
  }
}

interface WindowsBootPathFactsConnection {
  readonly port: MessagePort;
  readonly worker: Worker;
  readonly job: ReturnType<typeof openWindowsBootPathFactsJob>;
  readonly state: Int32Array;
}

class WindowsBootPathFactsSession {
  private connection: WindowsBootPathFactsConnection | undefined;
  private nextId = 0;
  active = true;

  constructor(private readonly entry: string, private readonly resourcePath: string) {}

  private start(): WindowsBootPathFactsConnection {
    const job = openWindowsBootPathFactsJob();
    const { port1, port2 } = new MessageChannel();
    const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    try {
      const workerData: WindowsBootPathFactsWorkerData = { port: port2, resourcePath: this.resourcePath, jobName: job.name, state };
      const worker = new Worker(this.entry, { workerData, transferList: [port2] });
      const connection = { port: port1, worker, job, state };
      const stopped = () => { if (this.connection === connection) this.stop(); };
      worker.on("error", stopped);
      worker.on("exit", stopped);
      port1.on("close", stopped);
      worker.unref();
      port1.unref();
      this.connection = connection;
      return connection;
    } catch {
      job.close();
      port1.close();
      port2.close();
      throw Object.assign(new Error("Windows boot path facts worker could not start"), { syscall: "worker", code: "EPIPE" });
    }
  }

  read<T>(args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T): T {
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(8 + argv.length);
    const id = ++this.nextId;
    frame.writeUInt32LE(argv.length);
    frame.writeUInt32LE(id, 4);
    argv.copy(frame, 8);
    try {
      const { port, state } = this.connection ?? this.start();
      const { waiting, replied, closed } = WindowsBootPathFactsState;
      if (Atomics.compareExchange(state, 0, replied, waiting) === closed) throw requestFailure({ kind: "framing" });
      const request: WindowsBootPathFactsRequest = { id, frame, maxBytes };
      port.postMessage(request);
      const remaining = deadline - performance.now();
      if (remaining <= 0 || Atomics.wait(state, 0, waiting, remaining) === "timed-out" || performance.now() >= deadline) {
        throw Object.assign(new Error("Windows boot path facts request timed out"), { code: "ETIMEDOUT" });
      }
      const reply = receiveMessageOnPort(port)?.message as WindowsBootPathFactsReply | undefined;
      if (reply?.id !== id) throw requestFailure({ kind: "framing" });
      if (reply.kind !== "facts") throw requestFailure(reply);
      if (Atomics.load(state, 0) !== replied) throw requestFailure({ kind: "framing" });
      return decode(reply.bytes);
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  private stop(): void {
    const connection = this.connection;
    if (!connection) return;
    this.connection = undefined;
    Atomics.store(connection.state, 0, WindowsBootPathFactsState.closed);
    try {
      connection.job.close();
    } finally {
      connection.port.close();
      void connection.worker.terminate().catch(() => {});
    }
  }

  close(): void {
    this.active = false;
    this.stop();
  }
}

const bootPathFacts = new AsyncLocalStorage<WindowsBootPathFactsSession>();

export async function withWindowsBootPathFacts<T>(entry: string, resourcePath: string, boot: () => Promise<T>): Promise<T> {
  const session = new WindowsBootPathFactsSession(entry, resourcePath);
  try {
    return await bootPathFacts.run(session, boot);
  } finally {
    session.close();
  }
}

export function readWindowsBootPathFacts<T>(args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T): T | undefined {
  const session = bootPathFacts.getStore();
  if (!session?.active) return undefined;
  const [verb, ...operands] = args;
  if (verb !== "--pin" && !(verb === "--dacl" && operands.every(arg => arg === "--access" || !arg.startsWith("--")))) return undefined;
  // The one-shot spawn converts ill-formed argv to scalar values and owns its NUL refusal.
  if (operands.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  return session.read(args, maxBytes, decode);
}
