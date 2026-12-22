/// <reference lib="es2024.sharedmemory" />
import { bindWindowsRootRequest, recordWindowsRootReply, replaceWindowsHomeProof, setWindowsHomeSessionRetirement } from "./windows-home-proof.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getRuntimePaths } from "../main/runtime-paths.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { toUSVString } from "node:util";
import { isWindowsPathKindHelperUnavailable, windowsPathKindHelperUnavailable } from "./windows-path-kind-errors.js";
import { raceWithAbort } from "./abortable-deadline.js";
import { windowsHelper } from "./windows-native-host.js";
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
  | { readonly kind: "exit"; readonly status: number }
  | { readonly kind: "native-refusal"; readonly status: number }
  | { readonly kind: "invalid-reply"; readonly bytes: Uint8Array };

export type WindowsBootPathFactsResult = { readonly kind: "facts"; readonly bytes: Uint8Array } | WindowsBootPathFactsFailure;
type WindowsBootPathFactsReply = WindowsBootPathFactsResult & { readonly id: number };

// A reply or refusal wakes the synchronous caller through shared state.
export const WindowsBootPathFactsState = { waiting: 0, replied: 1, starting: 2, closed: -1, startupFailed: -2 } as const;

export interface WindowsBootPathFactsWorkerData {
  readonly port: MessagePort;
  readonly handles: WindowsBootPathFactsHandles;
  readonly state: Int32Array;
  readonly runtime: boolean;
  readonly drive?: true;
}

export const INVALID_WINDOWS_PATH_FACTS_RESPONSE = "Invalid Windows path facts response";

function requestFailure(result: Exclude<WindowsBootPathFactsFailure, { kind: "invalid-reply" }>): Error {
  switch (result.kind) {
    case "startup": return windowsPathKindHelperUnavailable("Windows path facts helper did not complete startup");
    case "native-refusal":
    case "exit": return Object.assign(new Error("Windows path facts helper exited"), { status: result.status });
    case "timeout": return Object.assign(new Error("Windows boot path facts request timed out"), { code: "ETIMEDOUT" });
    case "overflow": return Object.assign(new Error("Windows path facts helper reply exceeds its limit"), { syscall: "spawn", code: "ENOBUFS" });
    case "framing": return new Error(INVALID_WINDOWS_PATH_FACTS_RESPONSE);
  }
}

interface WindowsBootPathFactsConnection {
  readonly port: MessagePort;
  readonly child: WindowsBootPathFactsProcess;
  readonly state: Int32Array;
  childExited: boolean;
  workerExited: boolean;
  onRelease?: () => void;
}

class WindowsBootPathFactsSession {
  private connection: WindowsBootPathFactsConnection | undefined;
  private cleanupFailed = false;
  private desktopDrain: WindowsBootPathFactsConnection | undefined;
  private desktopNeedsEof = false;
  private desktopDrainWait: Promise<void> | undefined;
  private driveTeardown: Promise<void> | undefined;
  private readonly retiringWorkers = new Map<Worker, Promise<void>>();
  private shutdownSignal: AbortSignal | undefined;
  private nextId = 0;
  private pendingBootRead = false;
  active = true;

  private executable: string | undefined;
  private identity: string | undefined;
  private refused = false;
  private workerFailed = false;
  private desktopFaulted = false;

  constructor(private readonly entry: string, private readonly assertCurrent?: () => void,
    private readonly runtime = false, private readonly drive = false, private readonly desktop = false) {}

  private get ownsHelper(): boolean {
    return this.runtime || this.assertCurrent !== undefined;
  }

  get canReplace(): boolean {
    return (this.refused || this.workerFailed) && !this.cleanupFailed
      && this.connection === undefined && this.retiringWorkers.size === 0;
  }

  private recordCleanupFailure(error: unknown): void {
    this.cleanupFailed = true;
    console.warn("Windows boot path facts cleanup failed", error);
  }

  private start(executable: string, deadline: number, onSpawnTiming?: (step: string, durationMs: number) => void): WindowsBootPathFactsConnection | undefined {
    // requestNative holds the verified helper path across this synchronous creation.
    const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    if (this.drive) state[0] = WindowsBootPathFactsState.starting;
    const { port1, port2 } = new MessageChannel();
    let child: WindowsBootPathFactsProcess | undefined;
    const spawnStarted = onSpawnTiming ? performance.now() : undefined;
    try {
      const onCleanupFailure = (error: Error) => this.recordCleanupFailure(error);
      child = this.drive
        ? startWindowsBootPathFactsProcess(executable, deadline, onCleanupFailure, true, "drive")
        : startWindowsBootPathFactsProcess(executable, deadline, onCleanupFailure, !this.runtime);
    } catch (error) {
      port1.close();
      port2.close();
      if (isWindowsPathKindHelperUnavailable(error)) throw error;
      throw requestFailure({ kind: "startup" });
    } finally {
      if (spawnStarted !== undefined) onSpawnTiming?.("spawn-path-kind-session", performance.now() - spawnStarted);
    }
    if (!child) {
      port1.close();
      port2.close();
      return undefined;
    }
    if (this.drive) windowsDriveSessionStats.starts++;
    const connection: WindowsBootPathFactsConnection = { port: port1, child, state, childExited: false, workerExited: false };
    if (this.drive) this.driveTeardown = new Promise(resolve => { connection.onRelease = resolve; });
    let worker: Worker;
    try {
      const workerData: WindowsBootPathFactsWorkerData = { port: port2, handles: child.handles, state, runtime: this.runtime, ...(this.drive ? { drive: true } : {}) };
      worker = new Worker(this.entry, { workerData, transferList: [port2] });
    } catch {
      port2.close();
      connection.workerExited = true;
      this.connection = connection;
      if (this.stop(deadline, !this.runtime && !this.drive)) return undefined;
      throw requestFailure({ kind: "startup" });
    }
    const stopped = () => {
      if (this.connection !== connection) return;
      if (desktopLease?.session === this) {
        retireWindowsDesktopPathFacts();
        return;
      }
      if (this.ownsHelper || this.drive) this.workerFailed = true;
      this.stop(0, !this.drive);
    };
    this.retiringWorkers.set(worker, new Promise(resolve => {
      worker.once("exit", code => {
        connection.workerExited = true;
        if ((this.ownsHelper || this.drive) && code !== 0) this.workerFailed = true;
        if (this.connection === connection) stopped();
        else if (connection.childExited) {
          this.release(connection);
        }
        this.retiringWorkers.delete(worker);
        resolve();
      });
    }));
    worker.on("error", () => {
      if ((this.ownsHelper || this.drive) && !connection.workerExited) this.workerFailed = true;
      stopped();
    });
    worker.unref();
    port1.unref();
    this.connection = connection;
    return connection;
  }

  private exchange(connection: WindowsBootPathFactsConnection, request: WindowsBootPathFactsRequest,
    failTransport: (error: Error) => never, checkDeadlineOnReceipt = false): WindowsBootPathFactsReply {
    const { id, deadline } = request;
    const { port, state } = connection;
    const { waiting, replied, closed } = WindowsBootPathFactsState;
    if (Atomics.compareExchange(state, 0, replied, waiting) === closed) failTransport(requestFailure({ kind: "framing" }));
    if (performance.now() >= deadline) return failTransport(requestFailure({ kind: "timeout" }));
    try {
      port.postMessage(request);
    } catch (error) {
      return failTransport(error as Error);
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return failTransport(requestFailure({ kind: "timeout" }));
    const wait = Atomics.wait(state, 0, waiting, remaining);
    if (!checkDeadlineOnReceipt && (wait === "timed-out" || performance.now() >= deadline)) {
      return failTransport(requestFailure({ kind: "timeout" }));
    }
    this.assertCurrent?.();
    const reply = receiveMessageOnPort(port)?.message as WindowsBootPathFactsReply | undefined;
    if (checkDeadlineOnReceipt && (performance.now() >= deadline || (!reply && wait === "timed-out"))) {
      return failTransport(requestFailure({ kind: "timeout" }));
    }
    if (reply?.id !== id) return failTransport(requestFailure({ kind: "framing" }));
    return reply;
  }

  async prepareDrive(executable: string, signal?: AbortSignal): Promise<void> {
    if (!this.active || this.workerFailed || this.cleanupFailed) return;
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs;
    const connection = this.connection ?? this.start(executable, deadline);
    if (!connection) return;
    const wait = Atomics.waitAsync(connection.state, 0, WindowsBootPathFactsState.starting, Math.max(0, deadline - performance.now()));
    if (wait.async) await raceWithAbort(wait.value, signal);
  }

  readDrive(executable: string, drive: string, waitMs: number): WindowsBootPathFactsResult | { kind: "not-ready" } {
    if (this.workerFailed || this.cleanupFailed) return { kind: "startup" };
    const connection = this.connection;
    if (!connection) {
      return { kind: this.start(executable, performance.now() + waitMs) ? "not-ready" : "startup" };
    }
    const state = Atomics.load(connection.state, 0);
    if (state === WindowsBootPathFactsState.starting) return { kind: "not-ready" };
    if (state === WindowsBootPathFactsState.startupFailed) return { kind: "startup" };
    const deadline = performance.now() + waitMs;
    const id = ++this.nextId;
    const frame = Buffer.alloc(6);
    frame.writeUInt32LE(id);
    frame.write(drive, 4, "ascii");
    windowsDriveSessionStats.requests++;
    const reply = this.exchange(connection, { id, frame, maxBytes: 64 * 1024, deadline }, error => { throw error; });
    if ((reply.kind === "facts" || reply.kind === "native-refusal")
      && Atomics.load(connection.state, 0) !== WindowsBootPathFactsState.replied) return { kind: "framing" };
    return reply;
  }

  get exhaustedDriveIds(): boolean {
    return this.nextId === 0xffffffff;
  }

  private frame(args: readonly string[]) {
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(8 + argv.length);
    const id = ++this.nextId;
    frame.writeUInt32LE(argv.length);
    frame.writeUInt32LE(id, 4);
    argv.copy(frame, 8);
    return { id, frame };
  }

  async readBootDacls(executable: string, identify: (() => string) | undefined, args: readonly string[],
    maxBytes: number, deadline: number, signal: AbortSignal, onSpawnTiming?: (step: string, durationMs: number) => void) {
    signal.throwIfAborted();
    if (!this.active || this.pendingBootRead || this.cleanupFailed || this.workerFailed || this.refused) {
      throw requestFailure({ kind: "startup" });
    }
    const image = identify?.();
    if ((this.connection || this.identity !== undefined) && (this.identity !== image || this.executable !== executable)) {
      throw windowsPathKindHelperUnavailable("Windows path facts helper identity changed");
    }
    this.pendingBootRead = true;
    try {
      if (!this.connection) {
        this.executable = executable;
        this.identity = image;
      }
      const connection = this.connection ?? this.start(executable, deadline, onSpawnTiming);
      if (!connection) return undefined;
      const { id, frame } = this.frame(args);
      const { port, state } = connection;
      const { replied, waiting, closed } = WindowsBootPathFactsState;
      if (Atomics.compareExchange(state, 0, replied, waiting) === closed) throw requestFailure({ kind: "framing" });
      if (performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
      port.postMessage({ id, frame, maxBytes, deadline } satisfies WindowsBootPathFactsRequest);
      const wait = Atomics.waitAsync(state, 0, waiting, Math.max(0, deadline - performance.now()));
      const status = wait.async ? await raceWithAbort(wait.value, signal) : wait.value;
      signal.throwIfAborted();
      if (status === "timed-out" || performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
      const reply = receiveMessageOnPort(port)?.message as WindowsBootPathFactsReply | undefined;
      if (reply?.id !== id || this.connection !== connection || reply.kind === "invalid-reply") throw requestFailure({ kind: "framing" });
      if (reply.kind === "startup") {
        // A fresh launch is safe only after the failed helper has stopped. The caller's
        // signal covers the remaining request budget, including asynchronous teardown.
        const released = new Promise<void>(resolve => { connection.onRelease = resolve; });
        if (!this.stop(0, false) && !this.cleanupFailed) await raceWithAbort(released, signal);
        if (connection.childExited && !this.cleanupFailed) return undefined;
      }
      if (reply.kind !== "facts") throw requestFailure(reply);
      if (Atomics.load(state, 0) !== replied) throw requestFailure({ kind: "framing" });
      recordWindowsRootReply(connection, args, reply.bytes);
      return reply.bytes;
    } catch (error) {
      this.stop(0, false);
      throw error;
    } finally {
      this.pendingBootRead = false;
    }
  }

  read<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T,
    oneShot: (deadline: number) => T, decodeInvalidFrameAsOneShot: boolean, identify?: () => string,
    onSpawnTiming?: (step: string, durationMs: number) => void): T {
    this.assertCurrent?.();
    const budget = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const deadline = performance.now() + budget;
    if (this.pendingBootRead) return oneShot(deadline);
    // Reserve half the original request for a verified one-shot read if the home session stalls.
    const sessionDeadline = this.runtime && isHomeRootRead(args) ? deadline - budget / 2 : deadline;
    if (this.cleanupFailed || this.refused || this.workerFailed) {
      if (this.runtime) return oneShot(deadline);
      throw windowsPathKindHelperUnavailable(this.cleanupFailed
        ? "Windows path facts helper teardown could not be confirmed"
        : "Windows path facts helper session was refused");
    }
    const recover = (): T => {
      this.assertCurrent?.();
      const result = oneShot(deadline);
      this.assertCurrent?.();
      return result;
    };
    let transportFault: unknown;
    const failTransport = (error: Error): never => {
      transportFault = error;
      throw error;
    };
    let completeRuntimeReply = false;
    try {
      if (this.ownsHelper) {
        const identity = identify?.();
        if (identity === undefined || (this.identity !== undefined
          && (identity !== this.identity || executable !== this.executable))) {
          const error = windowsPathKindHelperUnavailable("Windows path facts helper identity changed");
          if (this.runtime && identity !== undefined) return failTransport(error);
          throw error;
        }
        this.identity = identity;
        this.executable = executable;
        // Keep the session's owner, image and deadline checks around a daemon read.
        // A live connection continues to own its observations until retirement.
        if (!this.connection && windowsHelper?.available) return recover();
      }
      let connection: WindowsBootPathFactsConnection | undefined;
      try {
        if (!this.connection && !this.ownsHelper) {
          this.executable = executable;
          this.identity = desktopImageIdentity(identify);
        }
        connection = this.connection ?? this.start(executable, sessionDeadline, onSpawnTiming);
      } catch (error) {
        transportFault = error;
        throw error;
      }
      if (!connection) {
        if (this.runtime) return failTransport(requestFailure({ kind: "startup" }));
        return recover();
      }
      if (isRootObservation(args) && !this.ownsHelper
        && (this.identity === undefined || this.identity !== identify?.() || this.executable !== executable)) {
        return failTransport(windowsPathKindHelperUnavailable("Windows path facts helper identity changed"));
      }
      const bound = bindWindowsRootRequest(connection, args);
      const { id, frame } = this.frame(bound);
      const reply = this.exchange(connection, { id, frame, maxBytes, deadline: sessionDeadline }, failTransport);
      const { state } = connection;
      const { replied } = WindowsBootPathFactsState;
      if (!this.runtime && reply.kind === "startup" && this.stop(deadline)) return recover();
      if (reply.kind === "invalid-reply") {
        if (!this.runtime && decodeInvalidFrameAsOneShot) decode(reply.bytes);
        return failTransport(requestFailure({ kind: "framing" }));
      }
      if (reply.kind !== "facts" && (!this.runtime || reply.kind !== "native-refusal")) {
        const error = requestFailure(reply);
        if (this.runtime) return failTransport(error);
        throw error;
      }
      if (Atomics.load(state, 0) !== replied || (!this.runtime && this.ownsHelper && connection.child.exited(0))) {
        return failTransport(requestFailure({ kind: "framing" }));
      }
      completeRuntimeReply = this.runtime;
      if (reply.kind === "native-refusal") throw requestFailure(reply);
      recordWindowsRootReply(connection, bound, reply.bytes);
      const result = decode(reply.bytes);
      this.assertCurrent?.();
      return result;
    } catch (error) {
      if (completeRuntimeReply) throw error;
      if (this.ownsHelper) this.refused = true;
      const replay = this.runtime && error === transportFault;
      this.stop(this.assertCurrent ? performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs : deadline, !replay);
      if (replay) return recover();
      throw error;
    }
  }

  retireRuntime(): void {
    // Keep ownership until the worker drains. Reads meanwhile take the verified one-shot path.
    this.refused = true;
    this.stop(0, false);
  }

  // End boot-scope admission while keeping this connection alive for the desktop.
  transferToDesktop(): boolean {
    const connection = this.connection;
    if (!connection || this.desktopFaulted || this.nextId === 0 || this.identity === undefined || this.cleanupFailed
      || Atomics.load(connection.state, 0) !== WindowsBootPathFactsState.replied) return false;
    try { if (connection.child.exited(0)) return false; } catch { return false; }
    this.active = false;
    return true;
  }

  async retireDesktop(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    this.connection = undefined;
    this.desktopDrain = connection;
    Atomics.store(connection.state, 0, WindowsBootPathFactsState.closed);
    Atomics.notify(connection.state, 0);

    const errors: unknown[] = [];
    try {
      connection.child.closeJob();
    } catch (error) {
      errors.push(error);
      this.desktopNeedsEof = true;
    }
    try { connection.child.signalStop(); } catch (error) { errors.push(error); }
    if (!connection.workerExited) {
      try { connection.port.postMessage("retire" satisfies WindowsBootPathFactsCommand); } catch (error) { errors.push(error); }
    }
    await this.drainDesktopHandles(errors);
    if (errors.length) throw new AggregateError(errors, "Windows desktop path facts teardown failed");
  }

  private async drainDesktopHandles(errors: unknown[]): Promise<void> {
    const connection = this.desktopDrain;
    if (!connection) return;
    const deadline = performance.now() + TOOL_TIMEOUT_POLICY.shutdownCleanupMs;
    const poll = async (confirmed: () => boolean, message: string): Promise<boolean> => {
      try {
        while (!confirmed()) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw new Error(message);
          await new Promise<void>(resolve => setTimeout(resolve, Math.min(TOOL_TIMEOUT_POLICY.processGroupExitPollMs, remaining)));
        }
        return true;
      } catch (error) {
        errors.push(error);
        return false;
      }
    };
    const drainWorker = async () => {
      const drained = await poll(() => connection.workerExited, "Windows path facts worker drain was not confirmed");
      if (drained && this.desktopNeedsEof) {
        // The worker no longer borrows stdin. EOF lets an idle helper exit
        // even if the kill-on-close job handle could not be closed.
        this.desktopNeedsEof = false;
        try { connection.child.closeInput(); } catch (error) { errors.push(error); }
      }
      return drained;
    };
    const [childExited, workerExited] = await Promise.all([
      poll(() => connection.child.exited(0), "Windows path facts helper exit was not confirmed"),
      drainWorker(),
    ]);
    if (!childExited || !workerExited) return;
    this.desktopDrain = undefined;
    try { connection.port.close(); } catch (error) { errors.push(error); }
    try {
      connection.child.closeAfterExit();
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors);
      else errors.push(error);
    }
  }

  drainDesktop(retired: Promise<void>): Promise<void> {
    this.desktopDrainWait ??= (async () => {
      const errors: unknown[] = [];
      try { await retired; } catch (error) {
        if (error instanceof AggregateError) errors.push(...error.errors);
        else errors.push(error);
        await this.drainDesktopHandles(errors);
      }
      if (errors.length) throw new AggregateError(errors, "Windows desktop path facts teardown failed");
    })();
    return this.desktopDrainWait;
  }

  readDesktop(executable: string, args: readonly string[], maxBytes: number, expiry: number, identify?: () => string) {
    const connection = this.connection;
    if (!connection || this.executable !== executable || this.identity !== desktopImageIdentity(identify)
      || this.connection !== connection || this.nextId >= 0xffffffff
      || Atomics.load(connection.state, 0) !== WindowsBootPathFactsState.replied) return undefined;
    const bound = bindWindowsRootRequest(connection, args);
    const { id, frame } = this.frame(bound);
    try {
      const deadline = Math.min(expiry, performance.now() + WINDOWS_DESKTOP_EXCHANGE_MS);
      const reply = this.exchange(connection, { id, frame, maxBytes, deadline }, error => { throw error; }, true);
      if (this.connection !== connection) return undefined;
      if (reply.kind === "facts") recordWindowsRootReply(connection, bound, reply.bytes);
      return reply.kind === "facts" || reply.kind === "native-refusal" ? reply : undefined;
    } catch {
      return undefined;
    }
  }

  private stop(deadline: number, confirmSynchronously = true): boolean {
    const connection = this.connection;
    if (!connection) return false;
    this.connection = undefined;
    if (this.desktop) this.desktopFaulted = true;
    try {
      return this.stopConnection(connection, deadline, confirmSynchronously);
    } catch (error) {
      this.recordCleanupFailure(error);
      return false;
    }
  }

  private stopConnection(connection: WindowsBootPathFactsConnection, deadline: number, confirmSynchronously: boolean): boolean {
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
        if (!this.shutdownSignal?.aborted) {
          const timer = setTimeout(() => {
            if (this.shutdownSignal?.aborted) return;
            try { confirmExit(0); } catch (error) { this.recordCleanupFailure(error); }
          }, 10);
          timer.unref();
        }
        return false;
      }
      connection.childExited = true;
      if (connection.workerExited) this.release(connection);
      else connection.port.postMessage("retire" satisfies WindowsBootPathFactsCommand);
      return true;
    };
    const confirmed = confirmExit(confirmSynchronously && !this.cleanupFailed && performance.now() < deadline ? deadline : 0);
    if (!confirmed && confirmSynchronously && (this.active || this.ownsHelper) && !this.cleanupFailed) {
      this.recordCleanupFailure(new Error("Windows path facts helper exit was not confirmed"));
    }
    return confirmed && !this.cleanupFailed;
  }

  private release(connection: WindowsBootPathFactsConnection): void {
    connection.port.close();
    connection.child.close();
    connection.onRelease?.();
  }

  async close(signal?: AbortSignal): Promise<void> {
    this.shutdownSignal ??= signal;
    if (this.active) {
      this.active = false;
      const waitForChild = this.ownsHelper && signal === undefined;
      this.stop(waitForChild ? performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs : 0, signal === undefined && !this.drive);
    }
    if ((this.ownsHelper || this.drive) && !this.cleanupFailed && this.retiringWorkers.size > 0) {
      signal?.throwIfAborted();
      const workers = [...this.retiringWorkers];
      try {
        const exits = Promise.all(workers.map(([worker, exited]) => {
          worker.ref();
          return exited;
        }));
        await raceWithAbort(exits, signal);
      } finally {
        for (const [worker] of workers) worker.unref();
      }
    }
    if ((this.ownsHelper || this.drive) && this.cleanupFailed) {
      throw windowsPathKindHelperUnavailable("Windows path facts helper teardown could not be confirmed");
    }
    if (this.driveTeardown) await raceWithAbort(this.driveTeardown, signal);
    if (!this.drive && this.workerFailed) throw windowsPathKindHelperUnavailable("Windows path facts helper session was refused");
  }
}

declare const __AVE_WINDOWS_PATH_KIND_SHA256__: string | null;
export function getWindowsPathFactsWorkerEntry(): string | undefined {
  return typeof __AVE_WINDOWS_PATH_KIND_SHA256__ === "string"
    ? join(getRuntimePaths().mainDir, "windows-boot-path-facts-worker.js")
    : undefined;
}

const bootPathFacts = new AsyncLocalStorage<WindowsBootPathFactsSession>();
let scopedPins: WindowsBootPathFactsSession | undefined;
let runtimePathFacts: WindowsBootPathFactsSession | undefined;
let runtimePathFactsScoped = false;
let runtimePathFactsClosed = false;

const WINDOWS_DESKTOP_LEASE_MS = 10_000;
// Bound the speculative exchange independently of the full one-shot budget.
const WINDOWS_DESKTOP_EXCHANGE_MS = 100;

interface DesktopHomeSeal {
  readonly home: string;
  readonly rootIdentity: string;
}

interface DesktopPathFactsLease {
  readonly entry: string;
  readonly session: WindowsBootPathFactsSession;
  readonly seal: DesktopHomeSeal;
  readonly expiry: number;
  readonly timer: NodeJS.Timeout;
  active: boolean;
}

let desktopLease: DesktopPathFactsLease | undefined;
let desktopRetirement: { session: WindowsBootPathFactsSession; released: Promise<void> } | undefined;
let desktopRead: { lease?: DesktopPathFactsLease } | undefined;

function desktopImageIdentity(identify?: () => string): string | undefined {
  try { return identify?.(); } catch { return undefined; }
}

export function activateWindowsDesktopPathFacts(): void {
  if (desktopLease && !runtimePathFactsClosed) desktopLease.active = true;
}

export function retireWindowsDesktopPathFacts(): void {
  const lease = desktopLease;
  if (!lease) return;
  desktopLease = undefined;
  clearTimeout(lease.timer);
  const released = lease.session.retireDesktop();
  desktopRetirement = { session: lease.session, released };
  void released.catch(error => console.warn("Windows desktop path facts teardown failed", error));
}

export function withWindowsDesktopPathFacts<T>(read: () => T): T {
  if (desktopRead) return read();
  const observation: { lease?: DesktopPathFactsLease } = {};
  let result: T;
  desktopRead = observation;
  try {
    result = read();
  } finally {
    desktopRead = undefined;
  }
  // The callback has finished collecting rows and closing the pinned helper.
  const lease = observation.lease;
  if (lease && performance.now() >= lease.expiry) {
    if (desktopLease === lease) retireWindowsDesktopPathFacts();
    return read();
  }
  return result;
}

export function windowsDesktopPathFactsHome(): DesktopHomeSeal | undefined {
  return desktopRead ? desktopLease?.seal : undefined;
}

function isRootObservation(args: readonly string[]): boolean {
  const [verb, accepted = "", request = "", home = ""] = args;
  return args.length === 4 && verb === "--home-root" && /^(?:-|[a-f0-9]{32})$/.test(accepted)
    && /^[a-f0-9]{32}$/.test(request) && home.length > 0 && !home.startsWith("--");
}

export function readWindowsDesktopPathFacts<T>(executable: string, args: readonly string[], maxBytes: number,
  decode: (bytes: Uint8Array) => T, identify?: () => string): T | undefined {
  const [verb, ...operands] = args;
  const paths = verb === "--dacl" && operands[0] === "--access" ? operands.slice(1) : operands;
  if ((!isRootObservation(args) && verb !== "--pin" && verb !== "--dacl") || !paths.length || paths.some(arg => arg.startsWith("--"))) {
    throw new Error("Unsupported Windows desktop path facts request");
  }
  const lease = desktopLease;
  const observation = desktopRead;
  if (!observation || runtimePathFactsClosed || !lease?.active) return undefined;
  if (performance.now() >= lease.expiry) {
    retireWindowsDesktopPathFacts();
    return undefined;
  }
  if (paths.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  const reply = lease.session.readDesktop(executable, args, maxBytes, lease.expiry, identify);
  if (reply === undefined) {
    retireWindowsDesktopPathFacts();
    return undefined;
  }
  if (reply.kind === "native-refusal") throw requestFailure(reply);
  const result = decode(reply.bytes);
  observation.lease = lease;
  return result;
}

// A repair also ends outstanding admissions while a retired worker drains or no worker exists.
let homeRetirement = 0;

export function retireWindowsHomePathFacts(): void {
  homeRetirement++;
  retireWindowsDesktopPathFacts();
  runtimePathFacts?.retireRuntime();
}

function captureWindowsHomeSession() {
  const retired = homeRetirement;
  const runtime = runtimePathFacts;
  const lease = desktopLease;
  return {
    isCurrent: () => retired === homeRetirement && runtime === runtimePathFacts && lease === desktopLease,
    retire: retireWindowsHomePathFacts,
  };
}

setWindowsHomeSessionRetirement(captureWindowsHomeSession);

function ensureRuntimeSession(entry: string): WindowsBootPathFactsSession | undefined {
  if (!runtimePathFactsClosed && (runtimePathFacts === undefined || runtimePathFacts.canReplace)) {
    runtimePathFacts = new WindowsBootPathFactsSession(entry, undefined, true);
  }
  return runtimePathFacts;
}

/** Keep the worker and job across synchronous holder observations. The check still owns every read. */
export function withWindowsRuntimePathFacts<T>(check: () => T, entry = getWindowsPathFactsWorkerEntry()): T {
  if (process.platform !== "win32" || entry === undefined) return check();
  ensureRuntimeSession(entry);
  const previous = runtimePathFactsScoped;
  runtimePathFactsScoped = true;
  try {
    return check();
  } finally {
    runtimePathFactsScoped = previous;
  }
}

// A source test can own several successive installations without shutting down the host.
export async function _retireWindowsRuntimePathFactsForTest(signal: AbortSignal): Promise<void> {
  const session = runtimePathFacts;
  try {
    await session?.close(signal);
  } finally {
    if (runtimePathFacts === session) runtimePathFacts = undefined;
  }
}

export async function stopWindowsRuntimePathFacts(signal: AbortSignal): Promise<void> {
  runtimePathFactsClosed = true;
  replaceWindowsHomeProof();
  retireWindowsDesktopPathFacts();
  const results = await Promise.allSettled([runtimePathFacts?.close(signal), stopWindowsDriveSession(signal),
    desktopRetirement && raceWithAbort(desktopRetirement.session.drainDesktop(desktopRetirement.released), signal)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

class WindowsPinScope {
  private readonly session: WindowsBootPathFactsSession | undefined;
  private closed = false;
  private retirement: Promise<void> | undefined;

  constructor(private readonly signal: AbortSignal | undefined, private readonly assertOwner: (() => void) | undefined,
    entry: string | undefined) {
    if (process.platform === "win32" && entry !== undefined && existsSync(entry)) {
      this.session = new WindowsBootPathFactsSession(entry, () => this.assertCurrent());
    }
    signal?.addEventListener("abort", this.retire, { once: true });
  }

  private assertCurrent(): void {
    this.signal?.throwIfAborted();
    this.assertOwner?.();
  }

  private readonly retire = (): void => {
    this.retirement ??= this.session?.close();
    void this.retirement?.catch(() => {});
  };

  run<T>(check: () => T): T {
    if (this.closed) throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
    // Only the original synchronous observations borrow this session.
    const previous = scopedPins;
    scopedPins = this.session;
    try {
      this.assertCurrent();
      return check();
    } catch (error) {
      this.retire();
      throw error;
    } finally {
      scopedPins = previous;
    }
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.signal?.removeEventListener("abort", this.retire);
      this.retire();
    }
    return this.retirement ?? Promise.resolve();
  }
}

export function createWindowsPinScope(signal?: AbortSignal, assertOwner?: () => void, entry?: string) {
  return new WindowsPinScope(signal, assertOwner, entry);
}

export async function withWindowsBootPathFacts<T>(entry: string, boot: () => Promise<T>,
  desktopSeal?: (result: T) => DesktopHomeSeal | undefined): Promise<T> {
  const session = new WindowsBootPathFactsSession(entry, undefined, false, false, desktopSeal !== undefined);
  let transferred = false;
  try {
    const result = await bootPathFacts.run(session, boot);
    const seal = !runtimePathFactsClosed && !desktopLease && !desktopRetirement ? desktopSeal?.(result) : undefined;
    if (seal && process.platform === "win32") {
      const expiry = performance.now() + WINDOWS_DESKTOP_LEASE_MS;
      if (session.transferToDesktop()) {
        const timer = setTimeout(() => {
          if (desktopLease?.session === session) retireWindowsDesktopPathFacts();
        }, WINDOWS_DESKTOP_LEASE_MS).unref();
        desktopLease = { entry, session, seal, expiry, timer, active: false };
        transferred = true;
      }
    }
    return result;
  } finally {
    if (!transferred) await session.close();
  }
}

export function windowsBootFactsActive(): boolean {
  return bootPathFacts.getStore()?.active === true;
}

export async function readWindowsBootDaclBytes(executable: string, identify: (() => string) | undefined,
  args: readonly string[], maxBytes: number, deadline: number, signal: AbortSignal,
  onSpawnTiming?: (step: string, durationMs: number) => void): Promise<Uint8Array | undefined> {
  const [verb, ...operands] = args;
  if (!isRootObservation(args) && !(verb === "--dacl" && operands.every(arg => arg === "--access" || !arg.startsWith("--")))) {
    throw new Error("Unsupported Windows boot path facts request");
  }
  if (operands.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  return bootPathFacts.getStore()?.readBootDacls(executable, identify, args, maxBytes, deadline, signal, onSpawnTiming);
}

function isHomeRootRead(args: readonly string[]): boolean {
  return desktopRead !== undefined && (isRootObservation(args)
    || (args.length === 3 && args[0] === "--dacl" && args[1] === "--access"));
}

export function readWindowsBootPathFacts<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T,
  oneShot: (deadline: number) => T, identify?: () => string, onSpawnTiming?: (step: string, durationMs: number) => void): T | undefined {
  const [verb, ...operands] = args;
  const boot = bootPathFacts.getStore();
  const scope = verb === "--pin" ? scopedPins : undefined;
  const runtime = scope === undefined && !boot?.active && runtimePathFactsScoped;
  const session = scope ?? (runtime ? runtimePathFacts : boot);
  if (scope && !scope.active) {
    throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
  }
  const conditional = isRootObservation(args);
  if (!conditional && verb !== "--pin" && !(verb === "--dacl" && operands.every(arg => arg === "--access" || !arg.startsWith("--")))) return undefined;
  // The one-shot spawn converts ill-formed argv to scalar values and owns its NUL refusal.
  if (operands.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  if (runtime && !session?.active) {
    throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
  }
  if (!session?.active) {
    if (!isHomeRootRead(args) || runtimePathFactsClosed || process.platform !== "win32") return undefined;
    const target = conditional ? operands[2] : operands[1];
    // The handoff already knows the worker entry even when discovery is unavailable.
    // Use a separate runtime connection until the desktop can lend its boot connection.
    const lease = desktopLease;
    if (lease && (lease.active || target !== lease.seal.home)) return undefined;
    const entry = lease?.entry ?? getWindowsPathFactsWorkerEntry();
    if (entry === undefined) return undefined;
    return ensureRuntimeSession(entry)?.read(executable, args, maxBytes, decode, oneShot, true, identify, onSpawnTiming);
  }
  // Runtime reads use the same decoder as the one-shot request.
  return session.read(executable, args, maxBytes, decode, oneShot, runtime || (scope !== undefined && !boot?.active), identify, onSpawnTiming);
}

const WINDOWS_DRIVE_FAULT_LIMIT = 3;

let driveScope: { faults: number; replaced: boolean } | undefined;
let driveSession: { transport: WindowsBootPathFactsSession; image: string; executable: string } | undefined;
let driveRetirement: Promise<void> | undefined;
let driveIdle: NodeJS.Timeout | undefined;
let driveClosed = false;
let driveFaults = 0;

export const windowsDriveSessionStats = { requests: 0, discardedFaults: 0, starts: 0 };

export function createWindowsDriveOperation() {
  const operation = { faults: 0, replaced: false };
  return <T>(check: () => T): T => {
    if (process.platform !== "win32") return check();
    const previous = driveScope;
    driveScope = operation;
    try {
      return check();
    } finally {
      driveScope = previous;
    }
  };
}

// Every drive query asks the helper afresh; after boot, a query outside an operation is an operation of its own.
export function windowsDriveSessionEntry(): string | undefined {
  if (!driveScope && bootPathFacts.getStore()?.active) return undefined;
  if ((driveScope?.faults ?? 0) >= 2 || driveFaults >= WINDOWS_DRIVE_FAULT_LIMIT || driveClosed || driveRetirement
    || (!driveSession && driveScope?.replaced === true)) return undefined;
  return getWindowsPathFactsWorkerEntry();
}

export function retireWindowsDriveSession(signal?: AbortSignal): void {
  clearTimeout(driveIdle);
  const session = driveSession;
  if (!session) return;
  driveSession = undefined;
  driveRetirement = session.transport.close(signal);
  // Shutdown can observe a failed retirement even after background cleanup has finished.
  void driveRetirement.then(() => {
    driveRetirement = undefined;
  }, () => {
    driveClosed = true;
    console.warn("Windows drive classifier teardown could not be confirmed");
  });
}

async function stopWindowsDriveSession(signal: AbortSignal): Promise<void> {
  driveClosed = true;
  retireWindowsDriveSession(signal);
  if (driveRetirement) await raceWithAbort(driveRetirement, signal);
}

function ensureDriveSession(entry: string, executable: string, image: string) {
  if (!driveSession) {
    if (driveScope?.faults) driveScope.replaced = true;
    driveSession = { image, executable, transport: new WindowsBootPathFactsSession(entry, undefined, false, true) };
  }
  return driveSession;
}

function refreshDriveIdle(): void {
  clearTimeout(driveIdle);
  driveIdle = setTimeout(retireWindowsDriveSession, TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs).unref();
}

// Starting the transport obtains no mapping. Every query still checks the current image and worker state.
export function prepareWindowsDriveSession(entry: string, executable: string, image: string, signal?: AbortSignal): Promise<void> {
  const session = ensureDriveSession(entry, executable, image);
  if (session.image !== image || session.executable !== executable) return Promise.resolve();
  refreshDriveIdle();
  return session.transport.prepareDrive(executable, signal).catch(error => {
    if (driveSession === session) retireWindowsDriveSession();
    throw error;
  });
}

export function readWindowsDriveSession(entry: string, executable: string, image: string, drive: string, waitMs: number) {
  if (driveSession && (driveSession.image !== image || driveSession.executable !== executable)) {
    return { kind: "identity-changed" } as const;
  }
  if (driveSession?.transport.exhaustedDriveIds) {
    return { kind: "retired" } as const;
  }
  const session = ensureDriveSession(entry, executable, image);
  let result: ReturnType<WindowsBootPathFactsSession["readDrive"]>;
  try {
    result = session.transport.readDrive(executable, drive, waitMs);
  } catch (error) {
    result = { kind: (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT" ? "timeout" : "framing" };
  }
  if (result.kind === "facts" || result.kind === "native-refusal" || result.kind === "not-ready") {
    refreshDriveIdle();
    return result;
  }
  driveFaults++;
  if (driveScope) driveScope.faults++;
  return result;
}

export function recordDiscardedWindowsDriveFault(kind: WindowsBootPathFactsFailure["kind"]): void {
  windowsDriveSessionStats.discardedFaults++;
  console.warn("Windows drive classifier recovered via a fresh one-shot query", kind);
}
