import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";

export interface WindowsBootPathFactsRequest {
  readonly frame: Uint8Array;
  readonly ready: Int32Array;
  readonly maxBytes: number;
}

export type WindowsBootPathFactsReply = { readonly bytes: Uint8Array } | { readonly code: "EPIPE" | "ENOBUFS" };

export interface WindowsBootPathFactsWorkerData {
  readonly port: MessagePort;
  readonly resourcePath: string;
}

class WindowsBootPathFactsSession {
  private port: MessagePort | undefined;
  active = true;

  constructor(private readonly entry: string, private readonly resourcePath: string) {}

  private start(): MessagePort {
    const { port1, port2 } = new MessageChannel();
    try {
      const workerData: WindowsBootPathFactsWorkerData = { port: port2, resourcePath: this.resourcePath };
      const worker = new Worker(this.entry, { workerData, transferList: [port2] });
      // A failed worker cannot deliver facts. The synchronous waiter has its own deadline.
      worker.on("error", () => {});
      worker.unref();
      port1.on("close", () => { if (this.port === port1) this.port = undefined; });
      port1.unref();
      this.port = port1;
      return port1;
    } catch {
      port1.close();
      port2.close();
      throw Object.assign(new Error("Windows boot path facts worker could not start"), { syscall: "worker", code: "EPIPE" });
    }
  }

  read(args: readonly string[], maxBytes: number): Uint8Array {
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    if (args.some(arg => arg.includes("\0"))) throw new Error("Windows path facts request contains a NUL");
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(4 + argv.length);
    frame.writeUInt32LE(argv.length);
    argv.copy(frame, 4);
    const ready = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const port = this.port ?? this.start();
    const request: WindowsBootPathFactsRequest = { frame, ready, maxBytes };
    try {
      port.postMessage(request);
      const remaining = deadline - performance.now();
      if (remaining <= 0 || Atomics.wait(ready, 0, 0, remaining) === "timed-out") {
        throw Object.assign(new Error("Windows boot path facts request timed out"), { code: "ETIMEDOUT" });
      }
      const reply = receiveMessageOnPort(port)?.message as WindowsBootPathFactsReply | undefined;
      if (!reply || "code" in reply) {
        throw Object.assign(new Error("Windows boot path facts transport failed"), { syscall: "read", code: reply?.code ?? "EPIPE" });
      }
      return reply.bytes;
    } catch (error) {
      this.stopWorker();
      throw error;
    }
  }

  private stopWorker(): void {
    // Closing our port lets the worker close the pipe and kill the child,
    // including after a timeout while the child is inside an OS call.
    this.port?.close();
    this.port = undefined;
  }

  close(): void {
    this.active = false;
    this.stopWorker();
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

export function readWindowsBootPathFacts(args: readonly string[], maxBytes: number): Uint8Array | undefined {
  const session = bootPathFacts.getStore();
  if (!session?.active) return undefined;
  const [verb, ...operands] = args;
  if (verb !== "--pin" && !(verb === "--dacl" && !operands.includes("--parent") && !operands.includes("--content"))) return undefined;
  const reply = session.read(args, maxBytes);
  const status = (reply.at(0) ?? 0) - 0x30;
  if (status !== 0) throw Object.assign(new Error("Windows path facts helper refused the request"), { status });
  return reply.subarray(1);
}
