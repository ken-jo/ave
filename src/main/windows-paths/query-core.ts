import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withVerifiedWindowsExecutable } from "../../../scripts/lib/windows-locked-executable.mjs";
import type { CoreWindowsQueryParams } from "../../core-protocol/messages.js";
import type { CoreProcess } from "../core-process.js";
import { SessionCore } from "../session-core.js";
import { readDevelopmentOnlyEnvVar } from "../../shared/development-env-policy.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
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
export class WindowsQueryCore extends SessionCore {
  #writes: Promise<void> = Promise.resolve();

  constructor(private readonly binary: string, private readonly digest: string, private readonly home?: string, shared = false) {
    super(binary, (file, args, options) => withVerifiedWindowsExecutable(file, digest, path =>
      spawn(path, args, { ...options, cwd: dirname(path), shell: false })),
      TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs, home && Buffer.from(home, "utf16le").toString("hex"), shared);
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
    const core = this.core;
    const epoch = this.profileEpoch;
    if (!core || epoch === undefined || !this.ownsProfile) throw new Error("Search owner unavailable");
    const result = await core[method](epoch, request);
    if (!this.ownsProfile || this.core !== core || this.profileEpoch !== epoch) throw new Error("Search owner changed");
    return result;
  }

  async decidePolicy(evidence: string): Promise<string> {
    const core = this.core;
    const epoch = this.profileEpoch;
    if (!core || epoch === undefined || !this.ownsProfile) throw new Error("Policy owner unavailable");
    const decision = await core.windowsPolicy(epoch, evidence);
    if (!this.ownsProfile || this.profileEpoch !== epoch) throw new Error("Policy owner changed");
    return decision;
  }

  jobImage(): { binary: string; digest: string } {
    if (this.closed || (this.profileEpoch !== undefined && !this.ownsProfile)) throw new Error("Windows execution owner stopped");
    return { binary: this.binary, digest: this.digest };
  }

  async query(operation: Query, drive: string | undefined, timeout: number, expired: () => Error): Promise<string | null> {
    if (this.closed) throw new Error("Windows query service stopped");
    const end = performance.now() + timeout;
    // The caller may have only a few milliseconds left. Its timer must not
    // retire the shared session. Drain a late read under the OS watchdog.
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const observation = this.connect().then(core => {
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
    if (this.closed || !this.home) throw new Error("No Windows configuration owner");
    const epoch = this.core?.epoch ?? 1;
    const ready = this.connect();
    const next = this.#writes.then(async () => {
      const core = await ready;
      if (this.closed || core.state !== "ready" || core.epoch !== epoch
        || (this.profileEpoch !== undefined && !this.ownsProfile)) throw new Error("Windows configuration owner changed");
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
        if (this.closed || core.state !== "ready" || core.epoch !== epoch) throw new Error("Windows configuration owner changed");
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

}

let owner: WindowsQueryCore | undefined;

export function configureWindowsQueryCore(home: () => string): void {
  if (process.platform !== "win32" || typeof __AVE_WINDOWS_QUERY_CORE__ === "undefined" || !__AVE_WINDOWS_QUERY_CORE__) return;
  const { resourcePath, isPackaged } = getHostResources();
  const mode = readDevelopmentOnlyEnvVar("AVE_NATIVE_SESSION_CORE", process.env, isPackaged) === "1"
    ? "shared" : readDevelopmentOnlyEnvVar("AVE_NATIVE_WINDOWS_QUERIES", process.env, isPackaged);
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
