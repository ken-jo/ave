// One authenticated connection owns turn tickets and listener credentials.
// File ownership stays with the platform's existing profile lock.
import { setTimeout as delay } from "node:timers/promises";
import type { CoreWindowsLocalApiOperation, CoreWindowsRemoteTurnOperation } from "../core-protocol/messages.js";
import { recordCoreTransport } from "../lib/core-lifecycle.js";
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { HostExitAbortError, SessionOwnerLostError } from "../shared/host-exit-abort.js";
import type { CoreProcess } from "./core-process.js";

// Shared by the host-locked runtime and the development recovery probe.
export const SESSION_CONTROL_DEADLINE_MS = 10_000;

// Startup crosses both the desktop log and the headless stderr boundary.
// Never retain a launch exception, which can include a path or a credential.
export class SessionCoreStartupError extends Error {
  constructor() {
    super("Could not start the session core. Rebuild Ave with its matching core and restart.");
    this.name = "SessionCoreStartupError";
    delete this.stack;
  }
}

export class SessionCore {
  protected core?: CoreProcess;
  protected closed = false;
  #ready?: Promise<CoreProcess>;

  constructor(
    private readonly image: string,
    private readonly launch: ConstructorParameters<typeof CoreProcess>[2],
    private readonly deadlineMs: number,
    private readonly windowsRoot?: string,
    private readonly shared = false,
  ) {}

  protected connect(): Promise<CoreProcess> {
    this.#ready ??= this.#start();
    return this.#ready;
  }

  // The host already holds the exclusive profile transaction on Unix.
  async attachHostLock(held: () => boolean): Promise<void> {
    if (this.windowsRoot || this.closed || this.#hostLock || !held()) throw new Error("Profile owner unavailable");
    this.#hostLock = held;
    const core = await this.connect();
    this.#confirmProfile(core, core.epoch);
  }

  #hostLock?: () => boolean;
  #profileEpoch?: number;
  #profileLifetime?: AbortController;
  #resumeFailed = false;
  #restoring?: Promise<boolean>;
  #manualRestart?: Promise<boolean>;
  #inputWake?: AbortController;
  get profileEpoch(): number | undefined { return this.#profileEpoch; }
  get ownsProfile(): boolean {
    return !this.closed && (this.#hostLock?.() ?? true) && this.#profileEpoch !== undefined && this.core?.state === "ready" && this.core.epoch === this.#profileEpoch;
  }

  // A replacement transport alone does not own the profile. Both new and
  // resumed profiles get a fresh lifetime only after confirmation returns.
  get profileSignal(): AbortSignal {
    return this.ownsProfile && this.#profileLifetime
      ? this.#profileLifetime.signal
      : AbortSignal.abort(new SessionOwnerLostError("Profile owner unavailable"));
  }

  #confirmProfile(core: CoreProcess, epoch: number): void {
    if (this.closed || this.#hostLock?.() === false || this.core !== core || core.state !== "ready" || core.epoch !== epoch) {
      throw new Error("Profile owner lost");
    }
    this.#transfers.clear();
    this.#profileEpoch = epoch;
    this.#profileLifetime = new AbortController();
  }

  async acquireProfile(attachReader: () => void): Promise<void> {
    if (this.closed || !this.windowsRoot || this.#profileEpoch !== undefined) throw new Error("Profile owner unavailable");
    const core = await this.connect();
    const epoch = core.epoch;
    await core.windowsProfile(epoch, "reserve");
    attachReader();
    await core.windowsProfile(epoch, "confirm");
    this.#confirmProfile(core, epoch);
  }

  // The host's read guard outlives the core, so no other client can have written
  // in between. In shared mode the lost core may still be releasing its lock.
  async #resume(core: CoreProcess): Promise<void> {
    if (this.#profileEpoch === undefined) return;
    const epoch = core.epoch;
    const end = performance.now() + this.deadlineMs;
    try {
      if (this.#hostLock) {
        this.#confirmProfile(core, epoch);
        return;
      }
      for (;;) {
        try {
          await core.windowsProfile(epoch, "resume");
          break;
        } catch (error) {
          if (this.closed || core.state !== "ready" || core.epoch !== epoch || performance.now() >= end) throw error;
          await delay(100);
        }
      }
      await core.windowsProfile(epoch, "confirm");
      this.#confirmProfile(core, epoch);
    } catch {
      // Another loss brings another replacement, which tries again.
      this.#resumeFailed = core.state === "ready" && core.epoch === epoch;
    }
  }

  /** Waits until the replacement of a lost core holds the profile. False if none will. */
  profileRestored(): Promise<boolean> {
    this.#restoring ??= this.#waitForProfile().finally(() => { this.#restoring = undefined; });
    return this.#restoring;
  }

  get canResumeOnInput(): boolean {
    return !this.closed && this.#profileEpoch !== undefined && !this.#resumeFailed &&
      this.core?.state === "paused" && (this.#hostLock?.() ?? true);
  }

  // Only the caller of a new local input can authorize this restart. Check
  // again after the old pipes drain, immediately before spawning a new epoch.
  async recoverForInput(signal: AbortSignal, current: () => void): Promise<boolean> {
    if (signal.aborted) return false;
    if (await this.profileRestored()) return true;
    if (signal.aborted || this.closed || this.#profileEpoch === undefined || this.#resumeFailed || this.#hostLock?.() === false) return false;
    if (this.#manualRestart) return this.#manualRestart;
    const core = this.core;
    if (core?.state !== "paused") return false;
    current();
    if (signal.aborted) return false;
    this.#manualRestart = core.restartForInput()
      .then(() => this.profileRestored(), () => false)
      .finally(() => { this.#manualRestart = undefined; });
    this.#inputWake?.abort();
    this.#inputWake = undefined;
    return this.#manualRestart;
  }

  // A published listener can wait for a user-driven recovery, but cannot
  // trigger one. No polling or timeout while the supervisor is paused.
  async listenerRestored(reader: AbortSignal): Promise<boolean> {
    while (!this.closed && !reader.aborted) {
      if (await (this.#manualRestart ?? this.profileRestored())) return true;
      if (this.#manualRestart) continue;
      if (reader.aborted || !this.canResumeOnInput) return false;
      this.#inputWake ??= new AbortController();
      const changed = AbortSignal.any([reader, this.#inputWake.signal]);
      await new Promise<void>(resolve => changed.addEventListener("abort", () => resolve(), { once: true }));
    }
    return false;
  }

  async #waitForProfile(): Promise<boolean> {
    const end = performance.now() + 2 * this.deadlineMs;
    while (!this.ownsProfile) {
      const state = this.core?.state;
      if (this.closed || this.#profileEpoch === undefined || this.#resumeFailed || performance.now() >= end
        || !(state === "ready" || state === "lost" || state === "starting")) return false;
      await delay(50);
    }
    return true;
  }

  // Stop ends only the caller's wait. Keep each conversation's next claim
  // behind the outstanding receipt and any release owed for a late ticket.
  readonly #transfers = new Map<string, Promise<void>>();

  pendingTurnTransfer(sessionId: string): Promise<void> | undefined {
    return this.#transfers.get(sessionId);
  }

  async #transfer<T>(sessionId: string, stop: AbortSignal | undefined, send: () => Promise<T>, discard?: (value: T) => Promise<void>): Promise<T> {
    const previous = this.#transfers.get(sessionId);
    const receipt = previous ? previous.then(send) : send();
    let resolve!: () => void;
    const promise = new Promise<void>(release => { resolve = release; });
    this.#transfers.set(sessionId, promise);
    const done = () => {
      if (this.#transfers.get(sessionId) === promise) this.#transfers.delete(sessionId);
      resolve();
    };
    try {
      const value = await raceWithAbort(receipt, stop);
      stop?.throwIfAborted();
      done();
      return value;
    } catch (error) {
      void receipt.then(discard).then(done, done);
      throw error;
    }
  }

  async beginTurn(sessionId: string, stop?: AbortSignal): Promise<() => Promise<void>> {
    const core = this.core;
    const epoch = this.#profileEpoch;
    if (!core || epoch === undefined || !this.ownsProfile) throw new Error("Turn owner unavailable");
    const current = () => core === this.core && epoch === this.#profileEpoch && this.ownsProfile;
    const release = async (ticket: number) => {
      // Never return a ticket to a replacement, even if its numbers repeat.
      if (!current()) return;
      try {
        await core.sessionTurn(epoch, sessionId, ticket);
      } catch (error) {
        if (current()) throw error;
      }
    };
    const ticket = await this.#transfer(sessionId, stop, () => {
      stop?.throwIfAborted();
      if (!current()) throw new Error("Turn owner changed");
      return core.sessionTurn(epoch, sessionId, 0);
    }, release);
    if (!current()) throw new Error("Turn owner changed");
    return async () => {
      try {
        await this.#transfer(sessionId, stop, () => release(ticket));
      } catch (error) {
        if (!stop?.aborted) throw error;
      }
    };
  }

  decidePolicy(evidence: string): Promise<string> {
    return this.#profileRequest(this.profileSignal, (core, epoch) => core.sessionPolicy(epoch, evidence));
  }

  localApi(operation: CoreWindowsLocalApiOperation, digest: string, signal: AbortSignal): Promise<boolean> {
    return this.#profileRequest(signal, (core, epoch) => core.sessionLocalApi(epoch, operation, digest));
  }

  remoteTurn(operation: CoreWindowsRemoteTurnOperation, binding: string, ticket: number, signal: AbortSignal): Promise<number | null> {
    return this.#profileRequest(signal, (core, epoch) => core.sessionRemoteTurn(epoch, operation, binding, ticket));
  }

  async #profileRequest<T>(signal: AbortSignal, send: (core: CoreProcess, epoch: number) => Promise<T>): Promise<T> {
    const core = this.core;
    const epoch = this.#profileEpoch;
    // A replacement cannot answer for requests issued in the previous lifetime.
    if (!core || epoch === undefined || signal !== this.profileSignal || signal.aborted) throw new Error("Session owner unavailable");
    const result = await send(core, epoch);
    if (signal !== this.profileSignal || signal.aborted) throw new Error("Session owner changed");
    return result;
  }

  async #start(): Promise<CoreProcess> {
    const { CoreProcess } = await import("./core-process.js");
    if (this.closed) throw new Error("Session service stopped");
    const core = new CoreProcess(this.image, this.deadlineMs, this.launch,
      this.windowsRoot, this.shared, () => { void this.#resume(core); },
      (event, epoch) => {
        if ((event === "lost" || event === "timeout") && epoch === this.#profileEpoch) {
          this.#profileLifetime?.abort(new SessionOwnerLostError());
        }
        recordCoreTransport(event, epoch, this.shared);
      }, this.windowsRoot !== undefined || this.#hostLock !== undefined);
    this.core = core;
    try {
      await core.start();
    } catch {
      throw new SessionCoreStartupError();
    }
    return core;
  }

  beginShutdown(): void {
    this.core?.beginShutdown();
  }

  shutdown(): Promise<void> | undefined {
    this.closed = true;
    this.#inputWake?.abort();
    this.#profileLifetime?.abort(new HostExitAbortError());
    return this.core?.shutdown();
  }
}
