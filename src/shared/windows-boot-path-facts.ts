import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { toUSVString } from "node:util";
import { isWindowsPathKindHelperUnavailable, windowsPathKindHelperUnavailable } from "../main/windows-path-kind-launcher.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import {
  startWindowsBootPathFactsProcess, type WindowsBootPathFactsHandles, type WindowsBootPathFactsProcess,
} from "./windows-boot-path-facts-job.js";

export interface WindowsBootPathFactsRequest {
  readonly id: number;
  readonly frame: Uint8Array;
  readonly maxBytes: number;
  readonly deadline: number;
}

export type WindowsBootPathFactsCommand = WindowsBootPathFactsRequest | "retire";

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
  readonly child: WindowsBootPathFactsProcess;
  readonly state: Int32Array;
  childExited: boolean;
  workerExited: boolean;
}

class WindowsBootPathFactsSession {
  private connection: WindowsBootPathFactsConnection | undefined;
  private cleanupFailed = false;
  private nextId = 0;
  active = true;

  constructor(private readonly entry: string) {}

  private recordCleanupFailure(error: unknown): void {
    this.cleanupFailed = true;
    console.warn("Windows boot path facts cleanup failed", error);
  }

  private start(executable: string, deadline: number): WindowsBootPathFactsConnection | undefined {
    // requestNative holds the verified helper path across this synchronous creation.
    const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const { port1, port2 } = new MessageChannel();
    let child: WindowsBootPathFactsProcess | undefined;
    try {
      child = startWindowsBootPathFactsProcess(executable, deadline, error => this.recordCleanupFailure(error));
    } catch (error) {
      port1.close();
      port2.close();
      if (isWindowsPathKindHelperUnavailable(error)) throw error;
      throw requestFailure({ kind: "startup" });
    }
    if (!child) {
      port1.close();
      port2.close();
      return undefined;
    }
    const connection = { port: port1, child, state, childExited: false, workerExited: false };
    let worker: Worker;
    try {
      const workerData: WindowsBootPathFactsWorkerData = { port: port2, handles: child.handles, state };
      worker = new Worker(this.entry, { workerData, transferList: [port2] });
    } catch {
      port2.close();
      connection.workerExited = true;
      this.connection = connection;
      if (this.stop(deadline)) return undefined;
      throw requestFailure({ kind: "startup" });
    }
    const stopped = () => {
      if (this.connection === connection) this.stop(0);
    };
    worker.on("error", stopped);
    worker.on("exit", () => {
      connection.workerExited = true;
      if (connection.childExited) this.release(connection);
      else stopped();
    });
    worker.unref();
    port1.unref();
    this.connection = connection;
    return connection;
  }

  read<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T,
    oneShot: (deadline: number) => T): T {
    if (this.cleanupFailed) throw windowsPathKindHelperUnavailable("Windows path facts helper teardown could not be confirmed");
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(8 + argv.length);
    const id = ++this.nextId;
    frame.writeUInt32LE(argv.length);
    frame.writeUInt32LE(id, 4);
    argv.copy(frame, 8);
    const connection = this.connection ?? this.start(executable, deadline);
    if (!connection) return oneShot(deadline);
    try {
      const { port, state } = connection;
      const { waiting, replied, closed } = WindowsBootPathFactsState;
      if (Atomics.compareExchange(state, 0, replied, waiting) === closed) throw requestFailure({ kind: "framing" });
      const request: WindowsBootPathFactsRequest = { id, frame, maxBytes, deadline };
      if (performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
      port.postMessage(request);
      const remaining = deadline - performance.now();
      if (remaining <= 0 || Atomics.wait(state, 0, waiting, remaining) === "timed-out" || performance.now() >= deadline) {
        throw requestFailure({ kind: "timeout" });
      }
      const reply = receiveMessageOnPort(port)?.message as WindowsBootPathFactsReply | undefined;
      if (reply?.id !== id) throw requestFailure({ kind: "framing" });
      if (reply.kind === "startup" && this.stop(deadline)) return oneShot(deadline);
      if (reply.kind !== "facts") throw requestFailure(reply);
      if (Atomics.load(state, 0) !== replied) throw requestFailure({ kind: "framing" });
      return decode(reply.bytes);
    } catch (error) {
      this.stop(deadline);
      throw error;
    }
  }

  private stop(deadline: number): boolean {
    const connection = this.connection;
    if (!connection) return false;
    this.connection = undefined;
    try {
      return this.stopConnection(connection, deadline);
    } catch (error) {
      this.recordCleanupFailure(error);
      return false;
    }
  }

  private stopConnection(connection: WindowsBootPathFactsConnection, deadline: number): boolean {
    Atomics.store(connection.state, 0, WindowsBootPathFactsState.closed);
    Atomics.notify(connection.state, 0);
    try {
      connection.child.signalStop();
    } catch (error) {
      this.recordCleanupFailure(error);
    }
    try {
      connection.child.terminate();
    } catch (error) {
      this.recordCleanupFailure(error);
    }
    const confirmExit = (until: number): boolean => {
      if (!connection.child.exited(until)) {
        setTimeout(() => {
          try { confirmExit(0); } catch (error) { this.recordCleanupFailure(error); }
        }, 10).unref();
        return false;
      }
      connection.childExited = true;
      if (connection.workerExited) this.release(connection);
      else connection.port.postMessage("retire" satisfies WindowsBootPathFactsCommand);
      return true;
    };
    const confirmed = confirmExit(this.cleanupFailed ? 0 : deadline);
    if (!confirmed && this.active && !this.cleanupFailed) {
      this.recordCleanupFailure(new Error("Windows path facts helper exit was not confirmed"));
    }
    return confirmed && !this.cleanupFailed;
  }

  private release(connection: WindowsBootPathFactsConnection): void {
    connection.port.close();
    connection.child.close();
  }

  close(): void {
    this.active = false;
    this.stop(0);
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

export function readWindowsBootPathFacts<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T,
  oneShot: (deadline: number) => T): T | undefined {
  const session = bootPathFacts.getStore();
  if (!session?.active) return undefined;
  const [verb, ...operands] = args;
  if (verb !== "--pin" && !(verb === "--dacl" && operands.every(arg => arg === "--access" || !arg.startsWith("--")))) return undefined;
  // The one-shot spawn converts ill-formed argv to scalar values and owns its NUL refusal.
  if (operands.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  return session.read(executable, args, maxBytes, decode, oneShot);
}
