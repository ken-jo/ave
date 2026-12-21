import type { ChildProcess } from "node:child_process";
// Keep runtime imports independent of child-process code: spawn fixtures load this module inside their factory.
import { decodeWindowsNativeReply, windowsHelper } from "../shared/windows-native-host.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

// The host exits after this long without a request; the next one starts a fresh host.
export const WINDOWS_ACL_HOST_IDLE_MS = 30_000;

// One request line. Paths and SIDs are data the host decodes, never script text.
export interface WindowsAclRequest {
  readonly id: number;
  readonly paths: readonly string[];
  readonly capSids: readonly string[];
  readonly skipPackage: boolean;
  // Claim eligible paths before reading their descriptors. The native transaction takes the claimant from its token.
  readonly setOwner: boolean;
}

// The fixed process a host runs: the script travels in `args`, never in a request.
export interface WindowsAclHostLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: { readonly windowsHide: true; readonly env: Readonly<Record<string, string>> };
  // Synchronous launch callbacks hold the verified image and its parents across process creation.
  readonly spawnFacts?: <T>(spawn: WindowsAclHostSpawn<T>) => T;
  readonly spawnClaim?: (spawn: WindowsAclHostSpawn) => ChildProcess;
  readonly packageFamily?: string;
}

export interface WindowsAclLimits {
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

// Writes one request line and resolves with its reply after the matching end marker, unparsed. The caller validates the reply and discards refusals.
export interface WindowsAclTransport {
  request(request: WindowsAclRequest, launch: WindowsAclHostLaunch, limits: WindowsAclLimits): Promise<string>;
  // Kill the host, if any; idempotent. The next request starts a fresh host.
  discard(): void;
}

export type WindowsAclHostSpawn<T = ChildProcess> = (command: string, args: readonly string[], options: WindowsAclHostLaunch["options"]) => T;

// Fixtures install a request-level transport through the guarded setter. Product callers can only read the seam.
let transportOverride: WindowsAclTransport | undefined;
export const windowsAclTransportSeam = Object.freeze({
  get override(): WindowsAclTransport | undefined { return transportOverride; },
});

export function _setWindowsAclTransportForTest(transport: WindowsAclTransport | undefined): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Windows ACL transport override is test-only");
  transportOverride = transport;
}

// A host process failure: timeout, oversized reply, exit, error output, extra output or a failed write. Callers see it as they saw a failed probe
// process before, not as an access-rule refusal.
export class WindowsAclHostError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WindowsAclHostError";
  }
}

export class WindowsAclPackageTransportError extends WindowsAclHostError {}

interface PendingRequest {
  readonly resolve: (line: string) => void;
  readonly reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
  expiresAt?: number;
  readonly timeoutMs: number;
  readonly line: string;
  readonly maxBytes: number;
  readonly chunks: Buffer[];
  readonly endMarker: string;
  reply?: string;
  bytes: number;
  facts?: {
    readonly request: WindowsAclRequest;
    readonly launch: WindowsAclHostLaunch;
    pathIndex: number;
    claimRequested: boolean;
    packageRequested: boolean;
    waiting: boolean;
  };
}

interface HostStartup {
  readonly timer: NodeJS.Timeout;
  buffered: string;
}

const MAX_ERROR_OUTPUT_CHARS = 1024;
// The raw security descriptor contains a DACL with a 16-bit length.
const MAX_DESCRIPTOR_REPLY_BYTES = 128 * 1024;
const MAX_NATIVE_UINT32 = 0xffff_ffff;

function isPackageFactReply(reply: string): boolean {
  const sid = /^\{"value":"S-1-15-2-([0-9]{1,10}(?:-[0-9]{1,10}){6})"\}$/u.exec(reply)?.[1];
  if (sid !== undefined) return sid.split("-").every((part) => Number(part) <= MAX_NATIVE_UINT32);
  // Package failures use unsigned HRESULTs with the failure bit set.
  const code = Number(/^\{"error":([1-9][0-9]{0,9})\}$/u.exec(reply)?.[1]);
  return code >= 0x8000_0000 && code <= MAX_NATIVE_UINT32;
}

// JSON with every non-ASCII code unit escaped, so the host's input code page cannot alter a path.
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x00-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Pipes are sockets in a real child; they must not keep the parent alive either.
function unrefStream(stream: object | null): void {
  const unref: unknown = stream ? Reflect.get(stream, "unref") : undefined;
  if (typeof unref === "function") unref.call(stream);
}

// Serialize lazy host requests; idle shutdown must not keep the parent alive.
// Any failure kills the host and rejects the active request without retry; the next request starts fresh.
export class WindowsAclHost implements WindowsAclTransport {
  private child: ChildProcess | undefined;
  private launchKey: string | undefined;
  private pending: PendingRequest | undefined;
  private startup: HostStartup | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private factsHost: WindowsAclHost | undefined;
  private claimHost: WindowsAclHost | undefined;
  private factsRequestId = 0;
  // Hosts this instance has started; tests read it to tell reuse from a fresh start.
  starts = 0;

  constructor(private readonly spawnHost: WindowsAclHostSpawn, private readonly idleMs = WINDOWS_ACL_HOST_IDLE_MS) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  request(request: WindowsAclRequest, launch: WindowsAclHostLaunch, limits: WindowsAclLimits): Promise<string> {
    const { id, paths, capSids, skipPackage, setOwner } = request;
    return this.requestLine(id, asciiJson({ id, paths, capSids, skipPackage, setOwner }), launch, limits, launch.spawnFacts && {
      request, launch, pathIndex: 0, claimRequested: false, packageRequested: false, waiting: false,
    });
  }

  private requestLine(id: number, line: string, launch: WindowsAclHostLaunch, limits: WindowsAclLimits, facts?: PendingRequest["facts"]): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      // Callers serialize requests; a second one in flight would read the first one's reply.
      if (this.pending) {
        reject(new WindowsAclHostError("Windows ACL host is busy"));
        return;
      }
      this.clearIdleTimer();
      const key = JSON.stringify(launch);
      if (this.child && this.launchKey !== key) this.discard();
      this.pending = {
        resolve,
        reject,
        maxBytes: limits.maxBytes,
        chunks: [],
        endMarker: `END ${id}`,
        bytes: 0,
        timeoutMs: limits.timeoutMs,
        line: `${line}\n`,
        facts,
      };
      try {
        if (this.child) this.writeRequest(this.child);
        else this.start(launch, key);
      } catch (error) {
        if (this.child) this.fail(this.child, error);
        else {
          this.pending = undefined;
          reject(error);
        }
      }
    });
  }

  discard(): void {
    if (this.child) this.fail(this.child, new WindowsAclHostError("Windows ACL host was stopped"));
    this.clearIdleTimer();
  }

  private start(launch: WindowsAclHostLaunch, key: string): ChildProcess {
    const child = this.spawnHost(launch.command, launch.args, launch.options);
    this.child = child;
    this.launchKey = key;
    this.starts += 1;
    this.startup = {
      buffered: "",
      timer: setTimeout(() => this.fail(child, new WindowsAclHostError("Windows ACL host startup timed out")), TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs),
    };
    // Listeners stay attached after a failure so late events of a killed host are absorbed.
    child.on("error", (error) => this.fail(child, error));
    child.on("exit", (code, signal) => this.fail(child, new WindowsAclHostError(`Windows ACL host exited (${code ?? signal})`)));
    child.stdin?.on("error", (error) => this.fail(child, error));
    child.stdout?.on("data", (chunk: Buffer | string) => this.receive(child, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer | string) => this.fail(child, new WindowsAclHostError(
      `Windows ACL host failed: ${String(chunk).slice(0, MAX_ERROR_OUTPUT_CHARS)}`)));
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) unrefStream(stream);
    return child;
  }

  private receive(child: ChildProcess, chunk: Buffer): void {
    if (child !== this.child) return;
    const startup = this.startup;
    if (startup) {
      // Only an exact ASCII READY line is allowed, including when the pipe splits it.
      const buffered = startup.buffered + chunk.toString("latin1");
      if (!["READY\n", "READY\r\n"].some((line) => line.startsWith(buffered))) {
        this.fail(child, new WindowsAclHostError("Windows ACL host handshake is invalid"));
        return;
      }
      startup.buffered = buffered;
      if (buffered.endsWith("\n")) {
        clearTimeout(startup.timer);
        this.startup = undefined;
        this.writeRequest(child);
      }
      return;
    }
    const pending = this.pending;
    if (!pending) {
      this.fail(child, new WindowsAclHostError("Windows ACL host wrote outside a request"));
      return;
    }
    if (pending.facts?.waiting) {
      this.fail(child, new WindowsAclHostError("Windows ACL host wrote before receiving its fact"));
      return;
    }
    pending.bytes += chunk.length;
    // Count framing separately from the caller's reply budget.
    const framingBytes = Buffer.byteLength(pending.endMarker) + 4;
    if (pending.bytes > pending.maxBytes + framingBytes) {
      this.fail(child, new WindowsAclHostError("Windows ACL host reply exceeds its limit"));
      return;
    }
    pending.chunks.push(chunk);
    let buffered = Buffer.concat(pending.chunks);
    pending.chunks.length = 0;
    for (let newline = buffered.indexOf(0x0a); newline !== -1; newline = buffered.indexOf(0x0a)) {
      const line = buffered.subarray(0, newline).toString("utf8").replace(/\r$/, "");
      buffered = buffered.subarray(newline + 1);
      if (pending.facts && line.startsWith("FACT ")) {
        if (buffered.length !== 0 || pending.reply !== undefined || !this.requestFact(child, pending, line)) {
          this.fail(child, new WindowsAclHostError("Windows ACL host fact request is invalid"));
        } else {
          pending.bytes = 0;
        }
        return;
      }
      if (pending.reply === undefined) {
        if (pending.facts && (pending.facts.pathIndex !== pending.facts.request.paths.length
          || pending.facts.claimRequested !== pending.facts.request.setOwner)) {
          this.fail(child, new WindowsAclHostError("Windows ACL host skipped a native observation"));
          return;
        }
        if (Buffer.byteLength(line) > pending.maxBytes) {
          this.fail(child, new WindowsAclHostError("Windows ACL host reply exceeds its limit"));
          return;
        }
        pending.reply = line;
      } else {
        // Do not settle on the reply newline: the end marker bounds the response even when an extra line arrives in a later pipe chunk.
        if (line !== pending.endMarker || buffered.length !== 0) {
          this.fail(child, new WindowsAclHostError("Windows ACL host wrote more than one reply"));
          return;
        }
        this.complete(pending);
        return;
      }
    }
    if (pending.reply === undefined && buffered.length - Number(buffered.at(-1) === 0x0d) > pending.maxBytes) {
      this.fail(child, new WindowsAclHostError("Windows ACL host reply exceeds its limit"));
      return;
    }
    pending.chunks.push(buffered);
  }

  private requestFact(child: ChildProcess, pending: PendingRequest, line: string): boolean {
    const facts = pending.facts;
    if (!facts) return false;
    const { request, launch } = facts;
    const path = request.paths[facts.pathIndex];
    let operation: string;
    let operand: string;
    if (line === `FACT ${request.id} claim` && request.setOwner && !facts.claimRequested && launch.spawnClaim) {
      operation = "claim";
      operand = request.paths.join("\0");
      facts.claimRequested = true;
    } else if (line === `FACT ${request.id} descriptor` && path !== undefined
      && request.setOwner === facts.claimRequested) {
      operation = "descriptor";
      operand = path;
      facts.pathIndex += 1;
    } else if (line === `FACT ${request.id} package` && facts.pathIndex === request.paths.length
      && !facts.packageRequested && !request.skipPackage && launch.packageFamily) {
      operation = "package";
      operand = launch.packageFamily;
      facts.packageRequested = true;
    } else {
      return false;
    }
    facts.waiting = true;
    const spawn = facts.claimRequested ? launch.spawnClaim : launch.spawnFacts;
    if (!spawn) return false;
    let host: WindowsAclHost;
    if (facts.claimRequested) {
      this.claimHost ??= new WindowsAclHost(() => spawn(this.spawnHost));
      host = this.claimHost;
    } else {
      this.factsHost ??= new WindowsAclHost(() => spawn(this.spawnHost));
      host = this.factsHost;
    }
    const id = ++this.factsRequestId;
    const data = Buffer.from(operand, "utf16le").toString("hex");
    const readFact = async () => {
      const remaining = () => {
        const ms = Math.floor((pending.expiresAt ?? 0) - performance.now());
        if (this.pending !== pending || ms <= 0) throw new WindowsAclHostError("Windows ACL request expired");
        return ms;
      };
      const helper = windowsHelper;
      let timeoutMs = pending.timeoutMs;
      if (!facts.claimRequested && helper?.available) {
        const native = await launch.spawnFacts?.(() => helper.read(remaining()).exec([`--${operation}`, operand], MAX_DESCRIPTOR_REPLY_BYTES));
        timeoutMs = remaining();
        if (native) {
          const line = decodeWindowsNativeReply(native.stdout);
          if (native.status !== 0 || native.stderr.length || !/^[^\r\n]+\r\n$/u.test(line)) throw new WindowsAclHostError("Invalid Windows ACL fact");
          return line.slice(0, -2);
        }
      }
      return host.requestLine(id, `${id} ${operation} ${data}`, {
        command: "", args: [], options: launch.options,
      }, { timeoutMs, maxBytes: MAX_DESCRIPTOR_REPLY_BYTES });
    };
    void readFact().then(
      (reply) => {
        if (operation === "package" && !isPackageFactReply(reply)) {
          this.fail(child, new WindowsAclHostError("Windows ACL package fact reply is invalid"));
          return;
        }
        this.replyToFact(child, pending, reply);
      },
      (error: unknown) => this.fail(child, error),
    );
    return true;
  }

  private replyToFact(child: ChildProcess, pending: PendingRequest, line: string): void {
    if (this.child !== child || this.pending !== pending) return;
    if (!pending.facts || !child.stdin) {
      this.fail(child, new WindowsAclHostError("Windows ACL host fact pipe is unavailable"));
      return;
    }
    try {
      pending.facts.waiting = false;
      child.stdin.write(`${line}\n`, (error) => {
        if (error) this.fail(child, error);
      });
    } catch (error) {
      this.fail(child, error);
    }
  }

  private writeRequest(child: ChildProcess): void {
    const pending = this.pending!;
    try {
      pending.expiresAt = performance.now() + pending.timeoutMs;
      child.stdin!.write(pending.line, (error) => {
        if (error) this.fail(child, error);
      });
      // Arm only after the write; synchronous fixture replies may already have settled it.
      if (this.pending === pending) {
        pending.timer = setTimeout(() => this.fail(child, new WindowsAclHostError("Windows ACL host request timed out")), pending.timeoutMs);
      }
    } catch (error) {
      this.fail(child, error);
    }
  }

  private complete(pending: PendingRequest): void {
    this.claimHost?.discard();
    this.claimHost = undefined;
    this.pending = undefined;
    clearTimeout(pending.timer);
    this.idleTimer = setTimeout(() => this.discard(), this.idleMs);
    this.idleTimer.unref?.();
    pending.resolve(pending.reply!);
  }

  private fail(child: ChildProcess, error: unknown): void {
    if (child !== this.child) return;
    this.factsHost?.discard();
    this.factsHost = undefined;
    this.claimHost?.discard();
    this.claimHost = undefined;
    this.child = undefined;
    this.launchKey = undefined;
    if (this.startup) clearTimeout(this.startup.timer);
    this.startup = undefined;
    this.clearIdleTimer();
    try { child.kill(); } catch { /* An exited host has nothing left to kill. */ }
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(pending.facts?.packageRequested && pending.facts.waiting
        ? new WindowsAclPackageTransportError("Windows ACL package fact transport failed", { cause: error })
        : error);
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
