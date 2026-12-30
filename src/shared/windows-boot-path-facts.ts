/// <reference lib="es2024.sharedmemory" />
import { createDriveSessions, windowsDriveSessionStats } from "./windows-paths/drive-sessions.js";
import { existsSync, fstatSync } from "node:fs";
import { assertConfigurationIdentity, openConfigurationRead, type ConfigurationFileIdentity, type OpenConfigurationRead } from "./windows-paths/configuration-read.js";
import { join } from "node:path";
import { getRuntimePaths } from "../main/runtime-paths.js";
import { withWindowsPathKindHelper } from "../main/windows-paths/path-kind-launcher.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { toUSVString } from "node:util";
import type { WindowsConfigurationRename } from "./ave-home-configuration-rename.js";
import { isInt32Array, isSharedArrayBuffer, isUint8Array } from "node:util/types";
import { isWindowsHelperReplyOverflow, isWindowsPathKindHelperUnavailable, WindowsHelperReplyOverflowError, windowsPathKindHelperUnavailable } from "./windows-paths/path-kind-errors.js";
import { raceWithAbort } from "./abortable-deadline.js";
import { TOOL_TIMEOUT_POLICY } from "./tool-timeout-policy.js";
import {
  startWindowsBootPathFactsProcess, type WindowsBootPathFactsProcess,
} from "../main/windows-paths/path-facts-job.js";
import {
  INVALID_WINDOWS_PATH_FACTS_RESPONSE, isWindowsDaclAccessFlag, WindowsBootPathFactsState,
  type WindowsBootPathFactsCommand, type WindowsBootPathFactsFailure, type WindowsBootPathFactsReply,
  type WindowsBootPathFactsRequest, type WindowsBootPathFactsResult, type WindowsBootPathFactsWorkerData,
} from "./windows-paths/protocol.js";

function requestFailure(result: Exclude<WindowsBootPathFactsFailure, { kind: "invalid-reply" }>): Error {
  switch (result.kind) {
    case "startup": return windowsPathKindHelperUnavailable("Windows path facts helper did not complete startup");
    case "native-refusal":
    case "exit": return Object.assign(new Error("Windows path facts helper exited"), { status: result.status });
    case "timeout": return Object.assign(new Error("Windows boot path facts request timed out"), { code: "ETIMEDOUT" });
    case "overflow": return Object.assign(new WindowsHelperReplyOverflowError("Windows path facts helper reply exceeds its limit"), { syscall: "spawn" });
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

const idleQueue = Promise.resolve();

class WindowsBootPathFactsSession {
  private connection: WindowsBootPathFactsConnection | undefined;
  private cleanupFailed = false;
  private desktopDrain: WindowsBootPathFactsConnection | undefined;
  private desktopNeedsEof = false;
  private desktopDrainWait: Promise<void> | undefined;
  private releasePending: Promise<void> | undefined;
  private readonly retiringWorkers = new Map<Worker, Promise<void>>();
  private shutdownSignal: AbortSignal | undefined;
  private nextId = 0;
  private receiving = false;
  private queue: Promise<void> = idleQueue;
  active = true;

  private executable: string | undefined;
  private identity: string | undefined;
  private refused = false;
  private workerFailed = false;
  private desktopFaulted = false;

  constructor(private readonly entry: string, private readonly assertCurrent?: () => void,
    private readonly runtime = false, private readonly drive = false, private readonly desktop = false,
    private readonly assertInspection?: () => void) {}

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
    if (this.drive || this.assertInspection) this.releasePending = new Promise(resolve => { connection.onRelease = resolve; });
    let worker: Worker;
    try {
      const workerData: WindowsBootPathFactsWorkerData = {
        port: port2, handles: child.handles, state, runtime: this.runtime,
        ...(this.drive ? { drive: true } : {}), ...(this.assertInspection ? { inspection: true } : {}),
      };
      worker = new Worker(this.entry, { workerData, transferList: [port2] });
    } catch {
      port2.close();
      connection.workerExited = true;
      this.connection = connection;
      if (this.stop(deadline, !this.runtime && !this.drive && !this.assertInspection)) return undefined;
      throw requestFailure({ kind: "startup" });
    }
    const stopped = () => {
      if (this.connection !== connection) return;
      if (desktopLease?.session === this) {
        retireWindowsDesktopPathFacts();
        return;
      }
      if (this.ownsHelper || this.drive) this.workerFailed = true;
      this.stop(0, !this.drive && !this.assertInspection);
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

  private send(connection: WindowsBootPathFactsConnection, request: WindowsBootPathFactsRequest): number {
    const { port, state } = connection;
    const { waiting, replied, closed } = WindowsBootPathFactsState;
    if (Atomics.compareExchange(state, 0, replied, waiting) === closed) throw requestFailure({ kind: "framing" });
    if (performance.now() >= request.deadline) throw requestFailure({ kind: "timeout" });
    port.postMessage(request);
    const remaining = request.deadline - performance.now();
    if (remaining <= 0) throw requestFailure({ kind: "timeout" });
    return remaining;
  }

  private receive(connection: WindowsBootPathFactsConnection, request: WindowsBootPathFactsRequest,
    timedOut: boolean, checkDeadlineOnReceipt = false): WindowsBootPathFactsReply {
    const { deadline, id } = request;
    if (!checkDeadlineOnReceipt && (timedOut || performance.now() >= deadline)) throw requestFailure({ kind: "timeout" });
    this.assertCurrent?.();
    this.assertInspection?.();
    const reply = receiveMessageOnPort(connection.port)?.message as WindowsBootPathFactsReply | undefined;
    if (checkDeadlineOnReceipt && (performance.now() >= deadline || (!reply && timedOut))) throw requestFailure({ kind: "timeout" });
    if (reply?.id !== id) throw requestFailure({ kind: "framing" });
    return reply;
  }

  // Only synchronous authorization boundaries can enter here. They cannot yield between the verdict and the guarded effect.
  private exchange(connection: WindowsBootPathFactsConnection, request: WindowsBootPathFactsRequest,
    checkDeadlineOnReceipt = false): WindowsBootPathFactsReply {
    const remaining = this.send(connection, request);
    const wait = Atomics.wait(connection.state, 0, WindowsBootPathFactsState.waiting, remaining);
    return this.receive(connection, request, wait === "timed-out", checkDeadlineOnReceipt);
  }

  // A single consumer drains the port. The worker publishes the message before notifying,
  // so an immediate notification and an already-buffered reply follow the same path.
  async inspect<T>(decode: (bytes: Uint8Array) => T, executable: string, args: readonly string[], maxBytes: number, deadline: number, signal: AbortSignal,
    identify?: () => string, timing?: (step: string, durationMs: number) => void): Promise<T | undefined> {
    const turn = this.queue.then(async () => {
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
      if (!this.active || this.ownsHelper || this.drive || this.cleanupFailed || this.refused || this.workerFailed) {
        throw windowsPathKindHelperUnavailable("Windows path facts helper session is unavailable");
      }
      if (this.assertInspection) {
        this.assertInspection();
        const identity = identify?.();
        if (identity === undefined) return undefined;
        if (this.connection && (this.executable !== executable || this.identity !== identity)) {
          throw windowsPathKindHelperUnavailable("Windows path facts helper identity changed");
        }
        this.executable = executable;
        this.identity = identity;
      } else if (!this.connection && this.desktop) {
        this.executable = executable;
        this.identity = desktopImageIdentity(identify);
      }
      const connection = this.connection ?? this.start(executable, deadline, timing);
      if (!connection) return undefined;
      const request = this.request(args, maxBytes, deadline);
      this.receiving = true;
      try {
        const remaining = this.send(connection, request);
        const wait = Atomics.waitAsync(connection.state, 0, WindowsBootPathFactsState.waiting, remaining);
        const result = wait.async ? await raceWithAbort(wait.value, signal) : wait.value;
        signal.throwIfAborted();
        if (!this.active || this.connection !== connection) throw requestFailure({ kind: "framing" });
        const reply = this.receive(connection, request, result === "timed-out");
        if (reply.kind === "invalid-reply") throw requestFailure({ kind: "framing" });
        if (reply.kind !== "facts") throw requestFailure(reply);
        if (Atomics.load(connection.state, 0) !== WindowsBootPathFactsState.replied) throw requestFailure({ kind: "framing" });
        return decode(reply.bytes);
      } catch (error) {
        this.refused = true;
        this.stop(0, false);
        throw error;
      } finally {
        this.receiving = false;
      }
    });
    this.queue = turn.then(() => {}, () => {});
    return raceWithAbort(turn, signal);
  }

  private request(args: readonly string[], maxBytes: number, deadline: number): WindowsBootPathFactsRequest {
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(8 + argv.length);
    const id = ++this.nextId;
    frame.writeUInt32LE(argv.length);
    frame.writeUInt32LE(id, 4);
    argv.copy(frame, 8);
    return { id, frame, maxBytes, deadline };
  }

  private driveRequest(drive: string, deadline: number): WindowsBootPathFactsRequest {
    const id = ++this.nextId;
    const frame = Buffer.alloc(6);
    frame.writeUInt32LE(id);
    frame.write(drive, 4, "ascii");
    windowsDriveSessionStats.requests++;
    return { id, frame, maxBytes: 64 * 1024, deadline };
  }

  private driveInspections = 0;

  get idleDrive(): boolean {
    return this.active && !this.workerFailed && !this.cleanupFailed && !this.exhaustedDriveIds && this.driveInspections === 0
      && !!this.connection && Atomics.load(this.connection.state, 0) === WindowsBootPathFactsState.replied;
  }

  async inspectDrive(executable: string, drive: string, waitMs: number, signal: AbortSignal,
    assertCurrent?: () => void): Promise<WindowsBootPathFactsResult> {
    this.driveInspections++;
    const turn = this.queue.then(async (): Promise<WindowsBootPathFactsResult> => {
      signal.throwIfAborted();
      assertCurrent?.();
      if (!this.active || this.workerFailed || this.cleanupFailed || this.exhaustedDriveIds) return { kind: "startup" };
      const startup = TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs;
      // A returned drive worker must not retain its first request's AsyncLocalStorage context.
      const connection = this.connection ?? inspections.exit(() => this.start(executable, performance.now() + startup));
      if (!connection) return { kind: "startup" };
      const { starting, waiting, replied } = WindowsBootPathFactsState;
      if (Atomics.load(connection.state, 0) === starting) {
        const ready = Atomics.waitAsync(connection.state, 0, starting, startup);
        if (ready.async) await raceWithAbort(ready.value, signal);
      }
      signal.throwIfAborted();
      if (connection !== this.connection || Atomics.load(connection.state, 0) !== replied) return { kind: "startup" };
      assertCurrent?.();
      const request = this.driveRequest(drive, performance.now() + waitMs);
      const remaining = this.send(connection, request);
      const wait = Atomics.waitAsync(connection.state, 0, waiting, remaining);
      const result = wait.async ? await raceWithAbort(wait.value, signal) : wait.value;
      signal.throwIfAborted();
      if (result === "timed-out") return { kind: "timeout" };
      if (connection !== this.connection || Atomics.load(connection.state, 0) !== replied) return { kind: "framing" };
      return this.receive(connection, request, false);
    });
    this.queue = turn.then(() => {}, () => {});
    try { return await turn; }
    finally {
      this.driveInspections--;
      if (!this.driveInspections) this.queue = idleQueue;
    }
  }

  configurationTransport(): MessagePort | undefined {
    if (!this.assertInspection || !this.connection) return undefined;
    this.assertInspection();
    if (!this.active || this.workerFailed || this.cleanupFailed || this.refused) throw requestFailure({ kind: "framing" });
    return this.connection.port;
  }

  get exhaustedDriveIds(): boolean {
    return this.nextId === 0xffffffff;
  }

  private ownsImage(executable: string, identity: string | undefined): boolean {
    if (identity === undefined || (this.identity !== undefined
      && (identity !== this.identity || executable !== this.executable))) return false;
    this.identity = identity;
    this.executable = executable;
    return true;
  }

  checkDirectory(check: () => boolean | undefined): boolean | undefined {
    if (!this.active || !this.ownsHelper || this.cleanupFailed || this.refused || this.workerFailed) return undefined;
    return withWindowsPathKindHelper((executable, identify) => {
      this.assertCurrent?.();
      const deadline = performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
      if (!this.ownsImage(executable, identify?.())) return undefined;
      const result = check();
      this.assertCurrent?.();
      if (performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
      return result;
    });
  }

  read<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T,
    oneShot: (deadline: number) => T, decodeInvalidFrameAsOneShot: boolean, identify?: () => string,
    onSpawnTiming?: (step: string, durationMs: number) => void, pinDeadline?: number): T {
    this.assertCurrent?.();
    const budget = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
    const deadline = pinDeadline ?? performance.now() + budget;
    if (pinDeadline !== undefined && performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
    // Reserve half the original request for a verified one-shot read if the shared session stalls.
    const sessionDeadline = this.runtime && (isHomeRead(args) || isSharedPin(args)) ? deadline - budget / 2 : deadline;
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
    // A concurrent effect must never consume a queued inventory reply. Its verified one-shot gets fresh evidence.
    if (this.receiving) return recover();
    const request = this.request(args, maxBytes, sessionDeadline);
    let transportFault: unknown;
    const failTransport = (error: Error): never => {
      transportFault = error;
      throw error;
    };
    let completeRuntimeReply = false;
    try {
      if (this.ownsHelper) {
        const identity = identify?.();
        if (!this.ownsImage(executable, identity)) {
          const error = windowsPathKindHelperUnavailable("Windows path facts helper identity changed");
          if (this.runtime && identity !== undefined) return failTransport(error);
          throw error;
        }
      }
      let connection: WindowsBootPathFactsConnection | undefined;
      try {
        if (!this.connection && this.desktop && !this.ownsHelper) {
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
      let reply: WindowsBootPathFactsReply;
      try {
        reply = this.exchange(connection, request);
      } catch (error) {
        transportFault = error;
        throw error;
      }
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
      const result = decode(reply.bytes);
      this.assertCurrent?.();
      return result;
    } catch (error) {
      if (completeRuntimeReply) throw error;
      // A stopped worker cannot read the halves. Confirm teardown before admitting
      // another read under this same owner and pinned image.
      if (pinDeadline !== undefined && isWindowsHelperReplyOverflow(error, maxBytes)) {
        if (this.connection && !this.stop(deadline)) {
          throw windowsPathKindHelperUnavailable("Windows path facts helper teardown could not be confirmed");
        }
        throw error;
      }
      if (this.ownsHelper) this.refused = true;
      const replay = this.runtime && error === transportFault;
      this.stop(this.assertCurrent && pinDeadline === undefined ? performance.now() + budget : deadline, !replay);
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
    if (!connection || this.receiving || this.desktopFaulted || this.nextId === 0 || this.identity === undefined || this.cleanupFailed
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
    const argv = Buffer.from(args.join("\0"), "utf16le");
    const frame = Buffer.allocUnsafe(8 + argv.length);
    const id = ++this.nextId;
    frame.writeUInt32LE(argv.length);
    frame.writeUInt32LE(id, 4);
    argv.copy(frame, 8);
    try {
      const deadline = Math.min(expiry, performance.now() + WINDOWS_DESKTOP_EXCHANGE_MS);
      const reply = this.exchange(connection, { id, frame, maxBytes, deadline }, true);
      return this.connection === connection ? reply : undefined;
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
    if ((this.ownsHelper || this.drive || this.assertInspection) && !this.cleanupFailed && this.retiringWorkers.size > 0) {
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
    if ((this.ownsHelper || this.drive || this.assertInspection) && this.cleanupFailed) {
      throw windowsPathKindHelperUnavailable("Windows path facts helper teardown could not be confirmed");
    }
    if (this.releasePending) await raceWithAbort(this.releasePending, signal);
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

export function readWindowsDesktopPathFacts<T>(executable: string, args: readonly string[], maxBytes: number,
  decode: (bytes: Uint8Array) => T, identify?: () => string, pinDeadline?: number): T | undefined {
  const [verb, ...operands] = args;
  const paths = verb === "--dacl" && isWindowsDaclAccessFlag(operands[0]) ? operands.slice(1) : operands;
  if ((verb !== "--pin" && verb !== "--dacl") || !paths.length || paths.some(arg => arg.startsWith("--"))) {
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
  const reply = lease.session.readDesktop(executable, args, maxBytes, Math.min(lease.expiry, pinDeadline ?? Infinity), identify);
  if (reply?.kind !== "facts" && reply?.kind !== "native-refusal") {
    retireWindowsDesktopPathFacts();
    if (reply?.kind === "overflow" && pinDeadline !== undefined) throw requestFailure(reply);
    return undefined;
  }
  if (reply.kind === "native-refusal") throw requestFailure(reply);
  const result = decode(reply.bytes);
  observation.lease = lease;
  return result;
}

export function retireWindowsHomePathFacts(): void {
  retireWindowsDesktopPathFacts();
  runtimePathFacts?.retireRuntime();
}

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

const sharedPins = new AsyncLocalStorage<true>();

/** Ask the shared helper first for each path identity `work` reads. Unlike a holder start, a person's answer and the start it allows
 * go on with a one-shot helper when the shared one is closed or fails. This holds no helper: each read looks up the current one. */
export function withSharedWindowsPathFacts<T>(work: () => T): T {
  return process.platform === "win32" ? sharedPins.run(true, work) : work();
}

/** A scoped pin must still run under its owner's deadline, lifetime and identity checks. */
export function hasWindowsPinScope(): boolean {
  return scopedPins !== undefined || runtimePathFactsScoped || sharedPins.getStore() === true || desktopRead !== undefined;
}

/** A local directory check still belongs to the pin owner and its verified helper image.
 * Leave boot and desktop observations on their existing return-boundary checks. */
export function checkWindowsPinDirectory(check: () => boolean | undefined): boolean | undefined {
  if (desktopRead || bootPathFacts.getStore()?.active) return undefined;
  const session = scopedPins ?? (runtimePathFactsScoped || sharedPins.getStore() ? runtimePathFacts : undefined);
  return session?.checkDirectory(check);
}

function isSharedPin(args: readonly string[]): boolean {
  return args[0] === "--pin" && sharedPins.getStore() === true;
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
  retireWindowsDesktopPathFacts();
  const results = await Promise.allSettled([runtimePathFacts?.close(signal), drives.stopWindowsDriveSession(signal),
    ...Array.from(activeInspections, inspection => raceWithAbort(inspection.close(), signal)),
    desktopRetirement && raceWithAbort(desktopRetirement.session.drainDesktop(desktopRetirement.released), signal)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** A request owns its asynchronous observations. Never install its worker as a synchronous pin scope. */
interface PathInspectionOptions {
  /** Borrow only an active inventory session. Independently cancellable work keeps an isolated channel. */
  readonly reuseInventory?: boolean;
  readonly signal?: AbortSignal;
  readonly assertCurrent?: () => void;
  readonly entry?: string;
}

class PathInspection {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  readonly entry: string | undefined;
  private retirement?: Promise<void>;
  private facts?: WindowsBootPathFactsSession;
  private readonly inventory?: WindowsBootPathFactsSession;
  private drive?: InstanceType<typeof drives.DriveInspection>;

  constructor(private readonly options: PathInspectionOptions) {
    const signals = [this.controller.signal];
    if (options.signal) signals.push(options.signal);
    const parent = inspections.getStore();
    if (parent) signals.push(parent.signal);
    if (options.reuseInventory && !options.signal && !options.entry) {
      const session = parent ? parent.paths() : bootPathFacts.getStore();
      if (session?.active) this.inventory = session;
    }
    this.signal = AbortSignal.any(signals);
    this.entry = options.entry ?? getWindowsPathFactsWorkerEntry();
  }

  readonly assertCurrent = (): void => {
    this.signal.throwIfAborted();
    if (runtimePathFactsClosed || this.inventory?.active === false) {
      throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
    }
    try { this.options.assertCurrent?.(); }
    catch (error) {
      this.controller.abort(error);
      throw error;
    }
  };

  paths(): WindowsBootPathFactsSession | undefined {
    this.assertCurrent();
    if (this.inventory) return this.inventory;
    if (!this.entry) return undefined;
    this.facts ??= new WindowsBootPathFactsSession(this.entry, undefined, false, false, false, this.assertCurrent);
    return this.facts;
  }

  inspectDrive(executable: string, image: string, drive: string, waitMs: number, signal: AbortSignal) {
    this.drive ??= new drives.DriveInspection(this.entry, this.assertCurrent);
    return this.drive.inspectDrive(executable, image, drive, waitMs, signal);
  }

  private pendingRename?: Promise<void>;

  sendConfigurationRename(input: WindowsConfigurationRename): Promise<void> | undefined {
    this.assertCurrent();
    if (this.inventory || !this.entry) return undefined;
    const transport = this.facts?.configurationTransport() ?? this.entry;
    if (this.pendingRename) throw requestFailure({ kind: "framing" });
    this.pendingRename = requestConfigurationRename(transport, input, this.signal).finally(() => {
      this.pendingRename = undefined;
    });
    return this.pendingRename;
  }

  close(reuseDrive = false): Promise<void> {
    if (this.retirement) return this.retirement;
    const reusable = reuseDrive && !this.signal.aborted;
    this.controller.abort();
    const deadline = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    const closeFacts = () => this.facts?.close(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs));
    const retiring = this.pendingRename ? this.pendingRename.then(closeFacts, closeFacts) : closeFacts();
    this.retirement = Promise.allSettled([retiring, this.drive?.release(reusable, deadline)]).then(results => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    return this.retirement;
  }
}

const inspections = new AsyncLocalStorage<PathInspection>();
const activeInspections = new Set<PathInspection>();

/** Cancel pending native work when the request ends, including detached work that outlives the owner. */
export async function withWindowsPathInspection<T>(work: () => Promise<T>, options: PathInspectionOptions = {}): Promise<T> {
  if (process.platform !== "win32") return work();
  const inspection = new PathInspection(options);
  let completed = false;
  let result: T;
  activeInspections.add(inspection);
  try {
    inspection.assertCurrent();
    result = await inspections.run(inspection, work);
    inspection.assertCurrent();
    completed = true;
  } finally {
    try { await inspection.close(completed); }
    finally { activeInspections.delete(inspection); }
  }
  // Joining a retiring worker can yield. Recheck the caller at the actual return boundary.
  options.signal?.throwIfAborted();
  inspections.getStore()?.assertCurrent();
  if (runtimePathFactsClosed) throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
  options.assertCurrent?.();
  return result;
}

/** Send only to the request's private worker. Shared boot, desktop and admission workers never queue behind file IO. */
export async function readWindowsInspectionConfiguration(path: string, facts: ConfigurationFileIdentity): Promise<OpenConfigurationRead> {
  const owner = inspections.getStore();
  const transport = owner?.paths()?.configurationTransport();
  const { volumeSerialNumber, fileIndex, changeTime } = facts;
  const expected = { volumeSerialNumber, fileIndex, changeTime };
  const duration = TOOL_TIMEOUT_POLICY.windowsAclRequestMs;
  const deadline = performance.now() + duration;
  const timeout = AbortSignal.timeout(duration);
  const signal = owner ? AbortSignal.any([owner.signal, timeout]) : timeout;
  const pending = transport
    ? requestConfigurationRead(transport, path, expected, deadline)
    : openConfigurationRead(path, expected, deadline);
  try {
    const read = await raceWithAbort(pending, signal);
    owner?.assertCurrent();
    if (performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
    const opened = fstatSync(read.handle.fd, { bigint: true });
    assertConfigurationIdentity(opened, expected);
    if (!isUint8Array(read.bytes) || BigInt(read.bytes.byteLength) !== opened.size) throw requestFailure({ kind: "framing" });
    return read;
  } catch (error) {
    // The operation owns the descriptor until transfer. A late reply can never return bytes or leak a handle.
    void pending.then(read => read.handle.close()).catch(() => {});
    throw error;
  }
}

function requestConfigurationRead(transport: MessagePort, path: string, expected: ConfigurationFileIdentity,
  deadline: number): Promise<OpenConfigurationRead> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const failed = () => reject(requestFailure({ kind: "framing" }));
    port1.once("close", failed);
    port1.once("messageerror", failed);
    port1.once("message", (value: OpenConfigurationRead | { error: string; code?: string }) => {
      port1.off("close", failed);
      port1.close();
      if (!value || typeof value !== "object") return failed();
      if ("error" in value) reject(Object.assign(new Error(value.error), { code: value.code }));
      else resolve(value);
    });
    try {
      transport.postMessage({ operation: "read-configuration", path, expected, deadline, reply: port2 } satisfies WindowsBootPathFactsCommand, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      reject(error);
    }
  });
}

/** Never submit a write to an ambient worker. Undefined always means no command was sent. */
export function renameWindowsConfiguration(input: WindowsConfigurationRename): Promise<void> | undefined {
  return inspections.getStore()?.sendConfigurationRename(input);
}

function requestConfigurationRename(transport: MessagePort | string, input: WindowsConfigurationRename, signal: AbortSignal): Promise<void> {
  let joined: Promise<void> | undefined;
  const result = new Promise<void>((resolve, reject) => {
    const { claim, deadline } = input;
    if (!isInt32Array(claim) || !isSharedArrayBuffer(claim.buffer) || claim.length !== 1 || Atomics.load(claim, 0) !== 0
      || !Number.isFinite(deadline)) throw requestFailure({ kind: "framing" });
    const { port1, port2 } = new MessageChannel();
    const abort = () => cancel(signal.reason);
    const timeout = setTimeout(() => cancel(requestFailure({ kind: "timeout" })), Math.max(0, deadline - performance.now()));
    let settled = false;
    // Only cancellation before the worker claims the rename can conclude a request early.
    function cancel(error: unknown) {
      if (Atomics.compareExchange(claim, 0, 0, 2) === 0 || Atomics.load(claim, 0) === 2) finish(error);
    }
    function finish(error?: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      port1.close();
      // The result is published before the reply. A lost notification must never cause replay.
      const state = Atomics.compareExchange(claim, 0, 0, 2);
      if (state === 3) resolve();
      else if (state === 1) reject(Object.assign(new Error("Configuration rename outcome is unknown"), { code: "AVE_RENAME_UNCONFIRMED" }));
      else reject(error ?? requestFailure({ kind: "framing" }));
    }
    port1.once("close", () => finish());
    port1.once("messageerror", () => finish());
    port1.once("message", value => {
      if (typeof value?.error === "string") finish(Object.assign(new Error(value.error), { code: value.code }));
      else finish();
    });
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw requestFailure({ kind: "timeout" });
      const command = { operation: "rename-configuration", input, reply: port2 } satisfies WindowsBootPathFactsCommand;
      if (typeof transport === "string") {
        // Hot writes need no second inventory or path-kind child. The worker closes the
        // reply port and exits after releasing its native handles, including on cancellation.
        const worker = new Worker(transport, { workerData: command, transferList: [port2] });
        worker.once("error", finish);
        joined = new Promise(done => worker.once("exit", () => done()));
      } else {
        transport.postMessage(command, [port2]);
      }
    } catch (error) {
      finish(error);
      port2.close();
    }
  });
  return joined ? result.finally(() => joined) : result;
}

export function windowsPathInspectionSignal(): AbortSignal | undefined {
  const inspection = inspections.getStore();
  inspection?.assertCurrent();
  return inspection?.signal;
}

export function windowsDriveInspectionEntry(): string | undefined {
  const inspection = inspections.getStore();
  if (!inspection) return windowsDriveSessionEntry();
  return drives.canInspect() ? inspection.entry : undefined;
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
        desktopLease = { session, seal, expiry, timer, active: false };
        transferred = true;
      }
    }
    return result;
  } finally {
    if (!transferred) await session.close();
  }
}

/** The home root's permissions, or the identity of a path in the home's configuration. */
function isHomeRead(args: readonly string[]): boolean {
  return desktopRead !== undefined && (args[0] === "--pin" || args.length === 3 && args[0] === "--dacl" && isWindowsDaclAccessFlag(args[1]));
}

/** Boot read-back and inventory only. An inactive boot context cannot lend a retired connection. */
export function inspectWindowsBootPaths<T>(executable: string, args: readonly string[], maxBytes: number, deadline: number,
  signal: AbortSignal, decode: (bytes: Uint8Array) => T, identify?: () => string,
  timing?: (step: string, durationMs: number) => void): Promise<T | undefined> | undefined {
  const inspection = inspections.getStore();
  const boot = inspection ? inspection.paths() : bootPathFacts.getStore();
  if (!boot?.active || args.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  return boot.inspect(decode, executable, args, maxBytes, deadline, signal, identify, timing);
}

export function readWindowsBootPathFacts<T>(executable: string, args: readonly string[], maxBytes: number, decode: (bytes: Uint8Array) => T,
  oneShot: (deadline: number) => T, identify?: () => string, onSpawnTiming?: (step: string, durationMs: number) => void, pinDeadline?: number): T | undefined {
  const [verb, ...operands] = args;
  const boot = bootPathFacts.getStore();
  const scope = verb === "--pin" ? scopedPins : undefined;
  const runtime = scope === undefined && !boot?.active && runtimePathFactsScoped;
  const session = scope ?? (runtime ? runtimePathFacts : boot);
  if (scope && !scope.active) {
    throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
  }
  if (verb !== "--pin" && !(verb === "--dacl" && operands.every(arg => isWindowsDaclAccessFlag(arg) || !arg.startsWith("--")))) return undefined;
  // The one-shot spawn converts ill-formed argv to scalar values and owns its NUL refusal.
  if (operands.some(arg => arg.includes("\0") || toUSVString(arg) !== arg)) return undefined;
  if (runtime && !session?.active) {
    throw windowsPathKindHelperUnavailable("Windows path facts helper session is closed");
  }
  if (!session?.active) {
    // Outside boot and the desktop lease, one configuration read or write, or one answered card, checks the same paths many times.
    // Share the process only. A short write or a changed DACL can change the very next admission.
    if ((isSharedPin(args) || isHomeRead(args) && !windowsDesktopPathFactsHome())
      && !runtimePathFactsClosed && process.platform === "win32") {
      const entry = getWindowsPathFactsWorkerEntry();
      if (entry !== undefined) return ensureRuntimeSession(entry)?.read(executable, args, maxBytes, decode, oneShot, true, identify, onSpawnTiming, pinDeadline);
    }
    return undefined;
  }
  // Runtime reads use the same decoder as the one-shot request.
  return session.read(executable, args, maxBytes, decode, oneShot, runtime || (scope !== undefined && !boot?.active), identify, onSpawnTiming, pinDeadline);
}

const drives = createDriveSessions({
  open: entry => new WindowsBootPathFactsSession(entry, undefined, false, true),
  entry: getWindowsPathFactsWorkerEntry,
  bootActive: () => !!bootPathFacts.getStore()?.active,
  onIdle: expire => inspections.exit(() => setTimeout(expire, TOOL_TIMEOUT_POLICY.windowsDriveLocalityMs).unref()),
});

const { createWindowsDriveOperation, windowsDriveSessionEntry } = drives;
export { createWindowsDriveOperation };
export { windowsDriveSessionStats, recordDiscardedWindowsDriveFault } from "./windows-paths/drive-sessions.js";

export async function inspectWindowsDriveSession(entry: string, executable: string, image: string, drive: string,
  waitMs: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const inspection = inspections.getStore();
  if (inspection) return inspection.inspectDrive(executable, image, drive, waitMs, signal);
  return drives.inspectWindowsDriveSession(entry, executable, image, drive, waitMs, signal);
}
