import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withVerifiedWindowsExecutable } from "../../../scripts/lib/windows-locked-executable.mjs";
import type { CoreWindowsLocalApiOperation, CoreWindowsRemoteTurnOperation, CoreWindowsQueryParams } from "../../core-protocol/messages.js";
import { recordCoreTransport } from "../../lib/core-lifecycle.js";
import { readDevelopmentOnlyEnvVar } from "../../shared/development-env-policy.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { HostExitAbortError } from "../../shared/host-exit-abort.js";
import type { CoreProcess } from "../core-process.js";
import { getHostResources } from "../host-resources.js";

declare const __AVE_WINDOWS_QUERY_CORE__: { relativePath: string; sha256: string } | null;

function remaining(deadline: number): number {
  const ms = Math.ceil(deadline - performance.now());
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 0x7fff_ffff) throw new Error("Windows configuration deadline expired");
  return ms;
}

type Query = CoreWindowsQueryParams["operation"];

// At most 768 KiB of UTF-8 per frame. Never split a Unicode scalar across
// two buffers. Wait for the pipe to drain before allocating another part.
function* transcriptParts(text: string): Generator<string> {
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 256 * 1024, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield text.slice(offset, end);
    offset = end;
  }
}

/** Selected by the composition root, never by a worker or an IPC caller. A failed
 * owner remains selected so no query is replayed through a different process.
 * A lost core is replaced, and only this host can take its profile up again. */
export class WindowsQueryCore {
  #core?: CoreProcess;
  #ready?: Promise<CoreProcess>;
  #closed = false;

  #writes: Promise<void> = Promise.resolve();

  constructor(private readonly binary: string, private readonly digest: string, private readonly home?: string, private readonly shared = false) {}

  #profileEpoch?: number;
  #profileLifetime?: AbortController;
  #resumeFailed = false;
  #restoring?: Promise<boolean>;
  get profileEpoch(): number | undefined { return this.#profileEpoch; }
  get ownsProfile(): boolean {
    return !this.#closed && this.#profileEpoch !== undefined && this.#core?.state === "ready" && this.#core.epoch === this.#profileEpoch;
  }

  // A replacement transport alone does not own the profile. Both new and
  // resumed profiles get a fresh lifetime only after confirmation returns.
  get profileSignal(): AbortSignal {
    return this.ownsProfile && this.#profileLifetime
      ? this.#profileLifetime.signal
      : AbortSignal.abort(new Error("Profile owner unavailable"));
  }

  #confirmProfile(core: CoreProcess, epoch: number): void {
    if (this.#closed || this.#core !== core || core.state !== "ready" || core.epoch !== epoch) {
      throw new Error("Profile owner lost");
    }
    this.#profileEpoch = epoch;
    this.#profileLifetime = new AbortController();
  }

  async acquireProfile(attachReader: () => void): Promise<void> {
    if (this.#closed || !this.home || this.#profileEpoch !== undefined) throw new Error("Profile owner unavailable");
    this.#ready ??= this.#start();
    const core = await this.#ready;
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
    const end = performance.now() + TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs;
    try {
      for (;;) {
        try {
          await core.windowsProfile(epoch, "resume");
          break;
        } catch (error) {
          if (this.#closed || core.state !== "ready" || core.epoch !== epoch || performance.now() >= end) throw error;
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

  async #waitForProfile(): Promise<boolean> {
    const end = performance.now() + 2 * TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs;
    while (!this.ownsProfile) {
      const state = this.#core?.state;
      if (this.#closed || this.#profileEpoch === undefined || this.#resumeFailed || performance.now() >= end
        || !(state === "ready" || state === "lost" || state === "starting")) return false;
      await delay(50);
    }
    return true;
  }

  async beginTurn(sessionId: string): Promise<() => Promise<void>> {
    const core = this.#core;
    const epoch = this.#profileEpoch;
    if (!core || epoch === undefined || !this.ownsProfile) throw new Error("Turn owner unavailable");
    const ticket = await core.windowsTurn(epoch, sessionId, 0);
    const current = () => core === this.#core && epoch === this.#profileEpoch && this.ownsProfile;
    if (!current()) throw new Error("Turn owner changed");
    return async () => {
      // Losing the writer already discarded its turns. Never send an old
      // ticket to its replacement, even if that process issued the same number.
      if (!current()) return;
      try {
        await core.windowsTurn(epoch, sessionId, ticket);
      } catch (error) {
        // Losing the epoch while awaiting the receipt retires the ticket.
        // A refusal from the same live writer is still an error.
        if (current()) throw error;
      }
    };
  }

  localApi(operation: CoreWindowsLocalApiOperation, digest: string, signal: AbortSignal): Promise<boolean> {
    return this.#listenerRequest(signal, (core, epoch) => core.windowsLocalApi(epoch, operation, digest));
  }

  remoteTurn(operation: CoreWindowsRemoteTurnOperation, binding: string, ticket: number, signal: AbortSignal): Promise<number | null> {
    return this.#listenerRequest(signal, (core, epoch) => core.windowsRemoteTurn(epoch, operation, binding, ticket));
  }

  async #listenerRequest<T>(signal: AbortSignal, send: (core: CoreProcess, epoch: number) => Promise<T>): Promise<T> {
    const core = this.#core;
    const epoch = this.#profileEpoch;
    // A replacement owns a different listener even when it holds the same profile.
    if (!core || epoch === undefined || signal !== this.profileSignal || signal.aborted) throw new Error("Local API owner unavailable");
    const result = await send(core, epoch);
    if (signal !== this.profileSignal || signal.aborted) throw new Error("Local API owner changed");
    return result;
  }

  searchSessions(request: string): Promise<string> {
    return this.#indexRequest("windowsSessionSearch", request);
  }

  // A step that takes longer goes on beside the core's other work. Asking again
  // never holds up a save, and giving up drops this update, not the core.
  async updateSessionIndex(request: string): Promise<string> {
    const end = performance.now() + TOOL_TIMEOUT_POLICY.windowsSessionIndexStepMs;
    let reply = await this.#indexRequest("windowsSessionIndex", request);
    if (reply !== "pending") return reply;
    const wait = JSON.stringify({ op: "wait", token: JSON.parse(request).token });
    while (reply === "pending") {
      if (performance.now() >= end) throw new Error("Session index step expired");
      await delay(20);
      reply = await this.#indexRequest("windowsSessionIndex", wait);
    }
    return reply;
  }

  async #indexRequest(method: "windowsSessionSearch" | "windowsSessionIndex", request: string): Promise<string> {
    const core = this.#core;
    const epoch = this.#profileEpoch;
    if (!core || epoch === undefined || !this.ownsProfile) throw new Error("Search owner unavailable");
    const result = await core[method](epoch, request);
    if (!this.ownsProfile || this.#core !== core || this.#profileEpoch !== epoch) throw new Error("Search owner changed");
    return result;
  }

  async decidePolicy(evidence: string): Promise<string> {
    const core = this.#core;
    const epoch = this.#profileEpoch;
    if (!core || epoch === undefined || !this.ownsProfile) throw new Error("Policy owner unavailable");
    const decision = await core.windowsPolicy(epoch, evidence);
    if (!this.ownsProfile || this.#profileEpoch !== epoch) throw new Error("Policy owner changed");
    return decision;
  }

  jobImage(): { binary: string; digest: string } {
    if (this.#closed || (this.#profileEpoch !== undefined && !this.ownsProfile)) throw new Error("Windows execution owner stopped");
    return { binary: this.binary, digest: this.digest };
  }

  async #start(): Promise<CoreProcess> {
    const { CoreProcess } = await import("../core-process.js");
    if (this.#closed) throw new Error("Windows query service stopped");
    const core = new CoreProcess(this.binary, TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs,
      (file, args, options) => withVerifiedWindowsExecutable(file, this.digest, path =>
        spawn(path, args, { ...options, cwd: dirname(path), shell: false })),
      this.home && Buffer.from(this.home, "utf16le").toString("hex"), this.shared, () => { void this.#resume(core); },
      (event, epoch) => {
        if ((event === "lost" || event === "timeout") && epoch === this.#profileEpoch) {
          this.#profileLifetime?.abort(new Error("Profile owner lost"));
        }
        recordCoreTransport(event, epoch, this.shared);
      });
    this.#core = core;
    await core.start();
    return core;
  }

  async query(operation: Query, drive: string | undefined, timeout: number, expired: () => Error): Promise<string | null> {
    if (this.#closed) throw new Error("Windows query service stopped");
    const end = performance.now() + timeout;
    // The caller may have only a few milliseconds left. Its timer must not
    // retire the shared session. Drain a late read under the OS watchdog.
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.#ready ??= this.#start();
      const observation = this.#ready.then(core => {
        if (done || performance.now() >= end) throw expired();
        return core.windowsQuery(operation, drive, TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs);
      });
      const value = await Promise.race([observation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(expired()), timeout);
      })]);
      if (performance.now() >= end) throw expired();
      return value;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "timeout") throw expired();
      throw error;
    } finally {
      done = true;
      clearTimeout(timer);
    }
  }

  // Only one mutation can hold the grant slot. Queued work is bound to the
  // observed epoch. A restart never inherits it. A save's deadline starts when
  // it gets the slot: time spent behind other work is not its own.
  async #write<T>(run: (core: CoreProcess, epoch: number, transaction: string) => Promise<T>): Promise<T> {
    if (this.#closed || !this.home) throw new Error("No Windows configuration owner");
    const epoch = this.#core?.epoch ?? 1;
    this.#ready ??= this.#start();
    const ready = this.#ready;
    const next = this.#writes.then(async () => {
      const core = await ready;
      if (this.#closed || core.state !== "ready" || core.epoch !== epoch
        || (this.#profileEpoch !== undefined && !this.ownsProfile)) throw new Error("Windows configuration owner changed");
      return run(core, epoch, randomBytes(16).toString("hex"));
    });
    this.#writes = next.then(() => {}, () => {});
    return next;
  }

  replaceConfiguration(message: string, grant: () => void, signal: AbortSignal, limit: number | (() => number),
    beforePrepare?: () => void, transcript?: string, receipt?: (stamp: string) => void): Promise<string> {
    return this.#write(async (core, epoch, transaction) => {
      const deadline = typeof limit === "number" ? limit : limit();
      signal.throwIfAborted();
      // Direct permission writes can create a private stage during preparation.
      // Revalidate after waiting for the slot and again at the commit boundary.
      beforePrepare?.();
      let deadlineMs: number;
      try {
        const operation = transcript === undefined ? "prepare" : "prepareUpload";
        let prepared = await core.windowsConfiguration(epoch, { operation, transaction, message, deadlineMs: remaining(deadline) });
        if (transcript !== undefined) {
          if (prepared.status !== "uploading") throw new Error("Transcript upload unavailable");
          let index = 0;
          let scratch: Buffer | undefined;
          for (const part of transcriptParts(transcript)) {
            signal.throwIfAborted();
            remaining(deadline);
            scratch = await core.sendUploadPart(epoch, transaction, index++, part, signal, scratch);
          }
          signal.throwIfAborted();
          prepared = await core.windowsConfiguration(epoch, { operation: "sealTranscript", transaction, deadlineMs: remaining(deadline) });
        }
        if (prepared.status !== "ready") throw new Error("Windows configuration was not prepared");
        if (this.#closed || core.state !== "ready" || core.epoch !== epoch) throw new Error("Windows configuration owner changed");
        signal.throwIfAborted();
        deadlineMs = remaining(deadline);
        // Recheck the owner and claim this change exactly once. Do not yield between claim and dispatch.
        grant();
      } catch (error) {
        // No grant was sent. Disconnect or expiry also releases the held stage.
        await core.windowsConfiguration(epoch, { operation: "cancel", transaction, deadlineMs: TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs }).catch(() => {});
        throw error;
      }
      const reply = await core.windowsConfiguration(epoch, { operation: "grant", transaction, deadlineMs });
      if (!/^[CBAFX]$/u.test(reply.status)) throw new Error("Unconfirmed configuration replacement");
      if ("output" in reply) {
        if (reply.status !== "C" || !receipt) throw new Error("Unexpected append receipt");
        receipt(reply.output);
      } else if (receipt && reply.status === "C") {
        throw new Error("Missing append receipt");
      }
      return reply.status;
    });
  }

  settleJournal(message: string, current: () => void, timeout: number): Promise<"retired" | "retained"> {
    return this.#write(async (core, epoch, transaction) => {
      const deadline = performance.now() + timeout;
      current();
      if (!this.ownsProfile) throw new Error("Journal owner unavailable");
      const settle = () => core.windowsConfiguration(epoch, { operation: "settleJournal", transaction, message, deadlineMs: remaining(deadline) });
      let reply = await settle();
      while (reply.status === "settling") {
        await delay(20);
        reply = await settle();
      }
      if (reply.status !== "retired" && reply.status !== "retained") throw new Error("Journal settlement refused");
      return reply.status;
    });
  }

  migrateConfiguration(input: string, current: () => void, timeout: number): Promise<Buffer> {
    return this.#configuration("migrate", input, current, timeout);
  }

  recoverConfigurationMarker(input: string, current: () => void, timeout: number): Promise<Buffer> {
    return this.#configuration("recover", input, current, timeout);
  }

  #configuration(operation: "migrate" | "recover", message: string, current: () => void, timeout: number): Promise<Buffer> {
    const deadline = performance.now() + timeout;
    return this.#write(async (core, epoch, transaction) => {
      current();
      const deadlineMs = remaining(deadline);
      const reply = await core.windowsConfiguration(epoch, { operation, transaction, message, deadlineMs });
      current();
      if (!("output" in reply)) throw new Error("Windows configuration operation refused");
      return Buffer.from(reply.output, "utf8");
    });
  }

  shutdown(): Promise<void> | undefined {
    this.#closed = true;
    this.#profileLifetime?.abort(new HostExitAbortError());
    return this.#core?.shutdown();
  }
}

let owner: WindowsQueryCore | undefined;

export function configureWindowsQueryCore(home: () => string): void {
  if (process.platform !== "win32" || typeof __AVE_WINDOWS_QUERY_CORE__ === "undefined" || !__AVE_WINDOWS_QUERY_CORE__) return;
  const { resourcePath, isPackaged } = getHostResources();
  const mode = readDevelopmentOnlyEnvVar("AVE_NATIVE_WINDOWS_QUERIES", process.env, isPackaged);
  if (mode !== "1" && mode !== "shared") return;
  const { relativePath, sha256 } = __AVE_WINDOWS_QUERY_CORE__;
  owner ??= new WindowsQueryCore(resolve(resourcePath, "..", relativePath), sha256, home(), mode === "shared");
}

export function windowsJobCoreImage(): { binary: string; digest: string } | undefined {
  return owner?.jobImage();
}

export function windowsQueryCore(): WindowsQueryCore | undefined {
  return owner;
}
