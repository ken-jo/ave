import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { toUSVString } from "node:util";
import { isWindowsPathKindHelperUnavailable, windowsPathKindHelperUnavailable } from "../main/windows-path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import { startWindowsBootPathFactsProcess, type WindowsBootPathFactsHandles } from "./windows-boot-path-facts-job.js";

export interface WindowsBootPathFactsRequest {
  readonly id: number;
  readonly frame: Uint8Array;
  readonly maxBytes: number;
}

export type WindowsBootPathFactsFailure =
  | { readonly kind: "startup" | "framing" | "overflow" | "timeout" }
  | { readonly kind: "exit"; readonly status: number };

export type WindowsBootPathFactsResult = { readonly kind: "facts"; readonly bytes: Uint8Array } | WindowsBootPathFactsFailure;
type WindowsBootPathFactsReply = WindowsBootPathFactsResult & { readonly id: number };

// A reply or refusal wakes the synchronous caller through shared state.
export const WindowsBootPathFactsState = { waiting: 0, replied: 1, closed: -1 } as const;

export interface WindowsBootPathFactsWorkerData {
  readonly port: MessagePort;
  readonly handles: WindowsBootPathFactsHandles;
  readonly state: Int32Array;
}

function requestFailure(result: WindowsBootPathFactsFailure): Error {
  switch (result.kind) {
    case "startup": return windowsPathKindHelperUnavailable("Windows path facts helper did not complete startup");
    case "exit": return Object.assign(new Error("Windows path facts helper exited"), { status: result.status });
    case "timeout": return Object.assign(new Error("Windows boot path facts request timed out"), { code: "ETIMEDOUT" });
    case "overflow": return Object.assign(new Error("Windows path facts helper reply exceeds its limit"), { syscall: "spawn", code: "ENOBUFS" });
    case "framing": return new Error("Invalid Windows path facts response");
  }
}

interface WindowsBootPathFactsConnection {
  readonly port: MessagePort;
  readonly worker: Worker;
  readonly child: ReturnType<typeof startWindowsBootPathFactsProcess>;
  readonly state: Int32Array;
}

class WindowsBootPathFactsSession {
  private connection: WindowsBootPathFactsConnection | undefined;
  private stopFailure: unknown;
  private nextId = 0;
  active = true;

  constructor(private readonly entry: string) {}

  private start(executable: string): WindowsBootPathFactsConnection {
    // requestNative holds the verified helper path across this synchronous creation.
    const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const { port1, port2 } = new MessageChannel();
    let child: WindowsBootPathFactsConnection["child"];
    try {
      child = startWindowsBootPathFactsProcess(executable);
    } catch (error) {
      port1.close();
      port2.close();
      if (isWindowsPathKindHelperUnavailable(error)) throw error;
      throw requestFailure({ kind: "startup" });
    }
    try {
      const workerData: WindowsBootPathFactsWorkerData = { port: port2, handles: child.handles, state };
      const worker = new Worker(this.entry, { workerData, transferList: [port2] });
      const connection = { port: port1, worker, child, state };
      const stopped = () => {
        if (this.connection === connection) {
          try { this.stop(); } catch (error) { this.stopFailure = error; }
        }
      };
      worker.on("error", stopped);
      worker.on("exit", stopped);
      port1.on("close", stopped);
      worker.unref();
      port1.unref();
      this.connection = connection;
      return connection;
    } catch {
      try {
        child.terminate();
      } finally {
        child.close();
        port1.close();
        port2.close();
      }
      throw requestFailure({ kind: "startup" });
    }
  }

  read<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T): T {
    if (this.stopFailure) throw this.stopFailure;
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(8 + argv.length);
    const id = ++this.nextId;
    frame.writeUInt32LE(argv.length);
    frame.writeUInt32LE(id, 4);
    argv.copy(frame, 8);
    try {
      const { port, state } = this.connection ?? this.start(executable);
      const { waiting, replied, closed } = WindowsBootPathFactsState;
      if (Atomics.compareExchange(state, 0, replied, waiting) === closed) throw requestFailure({ kind: "framing" });
      const request: WindowsBootPathFactsRequest = { id, frame, maxBytes };
      port.postMessage(request);
      const remaining = deadline - performance.now();
      if (remaining <= 0 || Atomics.wait(state, 0, waiting, remaining) === "timed-out" || performance.now() >= deadline) {
        throw requestFailure({ kind: "timeout" });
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
      connection.child.terminate();
    } finally {
      connection.port.close();
      // Do not release borrowed handles while the worker can still enter a pipe call.
      void connection.worker.terminate().then(() => connection.child.close(), () => {});
    }
  }

  close(): void {
    this.active = false;
    this.stop();
    if (this.stopFailure) throw this.stopFailure;
  }
}

const bootPathFacts = new AsyncLocalStorage<WindowsBootPathFactsSession>();

export async function withWindowsBootPathFacts<T>(entry: string, boot: () => Promise<T>): Promise<T> {
  const session = new WindowsBootPathFactsSession(entry);
  try {
    return await bootPathFacts.run(session, boot);
  } finally {
    session.close();
  }
}

export function readWindowsBootPathFacts<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T): T | undefined {
  const session = bootPathFacts.getStore();
  if (!session?.active) return undefined;
  const [verb, ...operands] = args;
  if (verb !== "--pin" && !(verb === "--dacl" && operands.every(arg => arg === "--access" || !arg.startsWith("--")))) return undefined;
  // The one-shot spawn converts ill-formed argv to scalar values and owns its NUL refusal.
  if (operands.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  return session.read(executable, args, maxBytes, decode);
}
