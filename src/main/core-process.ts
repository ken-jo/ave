import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { Duplex } from "node:stream";
import type { EpochEvent } from "../lib/core-lifecycle.js";
import { CoreSession } from "../core-protocol/core-session.js";
import { CoreProtocolError } from "../core-protocol/errors.js";
import type { CoreWindowsConfigurationParams, CoreWindowsConfigurationResult, CoreWindowsLocalApiOperation, CoreWindowsRemoteTurnOperation, CoreWindowsQueryParams } from "../core-protocol/messages.js";
import type { CoreCloseReason } from "../core-protocol/transport.js";
import { StdioTransport } from "./core-stdio-transport.js";
import { killChild } from "../shared/process-signal.js";

type Launch = (file: string, args: string[], options: SpawnOptions) => ChildProcess;
const CONTROL_ONLY_SHUTDOWN_MS = 1_000;
// windows_session::relay exits before forwarding credentials or accepting work.
const RELAY_JOIN_TIMEOUT = 75;
type State = "new" | "starting" | "ready" | "lost" | "paused" | "failed" | "stopping" | "stopped";

interface Instance {
  transport: StdioTransport;
  session: CoreSession;
  profile: "unbound" | "pending" | "reserved" | "held";
  closed: Promise<number | null>;
  armDeadline: (deadlineMs: number) => void;
  shutdownRemaining?: () => number;
}

/** One private core. The host chooses its executable and owns its lifetime.
 * A restart replaces the whole session, including pending calls and credentials. */
export class CoreProcess {
  readonly #restarts: number[] = [];
  #state: State = "new";
  #epoch = 0;
  #active?: Instance;
  #shutdown?: Promise<void>;
  // Only a host that confirmed its reader can skip the exclusive probe on reconnect.
  #canResumeProfile = false;

  constructor(
    private readonly executable: string,
    private readonly deadlineMs: number,
    private readonly launch: Launch,
    private readonly windowsConfigurationRoot?: string,
    private readonly shared = false,
    private readonly onReplaced?: () => void,
    private readonly observe?: (event: EpochEvent, epoch: number) => void,
    private readonly sessionControl = false,
  ) {
    if (!isAbsolute(executable) || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 0x7fff_ffff) {
      throw new Error("Invalid core launch parameters");
    }
  }

  get state(): State { return this.#state; }
  get epoch(): number { return this.#epoch; }

  #record(event: EpochEvent): void {
    // The observer never receives the launch arguments, close message or credentials.
    try { this.observe?.(event, this.#epoch); } catch { /* Diagnostics cannot interrupt cleanup. */ }
  }

  async start(): Promise<void> {
    if (this.#state !== "new") throw new Error("Core process already started");
    await this.#startEpoch("initial");
  }

  // A fresh input may fund one replacement, never another automatic retry budget.
  async restartForInput(): Promise<void> {
    if (this.#state !== "paused" || this.#active || this.#shutdown) throw new Error("Core is not paused");
    await this.#startEpoch("input");
    this.onReplaced?.();
  }

  async #startEpoch(trigger: "initial" | "replacement" | "input"): Promise<void> {
    this.#state = "starting";
    const epoch = ++this.#epoch;
    try {
      const key = randomBytes(32);
      const child = this.launch(this.executable, [this.shared ? "--shared-stdio" : "--stdio"], {
        windowsHide: true,
        env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
        stdio: ["pipe", "pipe", "inherit", "pipe"],
      });
      const owner = child.stdio[3];
      const lost: CoreCloseReason = { code: "peer-lost", message: "Core process lost" };
      if (!child.stdin || !child.stdout || !(owner instanceof Duplex)) {
        child.on("error", () => {});
        killChild(child);
        throw new CoreProtocolError("peer-lost", "Missing core pipes");
      }

      let forceTimer: NodeJS.Timeout | undefined;
      let reason: CoreCloseReason | undefined;
      const armDeadline = (deadlineMs: number) => {
        forceTimer ??= setTimeout(() => killChild(child, "SIGKILL"), deadlineMs);
      };
      const transport = new StdioTransport(child.stdout, child.stdin);
      const session = new CoreSession(transport, closed => {
        reason = closed;
        if (this.#state === "ready") {
          this.#state = "lost";
          this.#record(closed.code === "timeout" ? "timeout" : "lost");
          if (closed.code === "timeout") {
            // The channel watchdog already expired. Do not wait a second deadline.
            killChild(child, "SIGKILL");
            return;
          }
        }
        armDeadline(this.#active?.shutdownRemaining?.() ?? this.deadlineMs);
      });
      const closed = new Promise<number | null>(resolve => {
        child.on("error", () => session.close(lost));
        owner.on("error", () => session.close(lost));
        // Wait for process termination and pipe drainage, not just EOF or a kill request.
        child.once("close", code => {
          session.close(lost);
          clearTimeout(forceTimer);
          owner.destroy();
          resolve(code);
        });
      });
      const active: Instance = { session, transport, closed, armDeadline, profile: "unbound" };
      this.#active = active;
      owner.write(key);
      await session.start({
        deadlineMs: this.deadlineMs, epoch, nonce: key.toString("hex"),
        ...(this.windowsConfigurationRoot !== undefined ? { windowsConfigurationRoot: this.windowsConfigurationRoot } : {}),
        ...(this.sessionControl === true ? { sessionControl: true } : {}),
        latchedBootVerdict: null,
        capabilities: { browser: false, dialogs: false, terminal: "main" },
        host: {
          userDataPath: "", resourcePath: "", systemLocale: "ko", isPackaged: false, execPath: process.execPath,
          appVersion: "dev", secretBackend: "none", singleInstanceLock: false, launch: "headless",
          corpCa: { enabled: false, commonName: "", debugLog: false },
        },
      });
      if (this.#shutdown || reason) throw new CoreProtocolError("peer-lost", "Core stopped during startup");
      this.#state = "ready";
      this.#record(epoch === 1 ? "ready" : "reconnected");
      void closed.then(code => {
        if (this.#shutdown) return;
        // Keep the failed peer for shutdown to report. Never reconnect mid-quit.
        if (active.shutdownRemaining) {
          this.#state = "failed";
          return;
        }
        this.#active = undefined;
        const now = performance.now();
        while (this.#restarts.length && now - this.#restarts[0] >= 300_000) this.#restarts.shift();
        const recoverable = reason?.code === "timeout" || (code !== 0 && reason?.code === "peer-lost");
        // A profile lost halfway through boot has no reader that keeps others out.
        if ((!this.#canResumeProfile && active.profile !== "unbound") || !recoverable) {
          this.#state = "failed";
          return;
        }
        if (this.#restarts.length >= 3) {
          this.#state = this.sessionControl && (this.windowsConfigurationRoot === undefined || this.#canResumeProfile)
            ? "paused" : "failed";
          return;
        }
        this.#restarts.push(now);
        // Failure to authenticate a replacement is terminal. Never retry the failed request.
        void this.#startEpoch("replacement").then(this.onReplaced).catch(() => { /* #startEpoch records the failure. */ });
      });
    } catch (error) {
      this.#active?.session.close();
      const code = await this.#active?.closed;
      this.#active = undefined;
      // Only the next local input can retry. A second failed join is terminal.
      const mayResume = trigger === "replacement" && this.shared && this.sessionControl && this.#canResumeProfile
        && code === RELAY_JOIN_TIMEOUT && error instanceof CoreProtocolError && error.code === "peer-lost";
      if (!this.#shutdown) this.#state = mayResume ? "paused" : "failed";
      this.#record(this.#shutdown ? "start-cancelled" : epoch === 1 ? "start-failed" : "restart-failed");
      throw error;
    }
  }

  ping(): Promise<void> {
    if (this.#state !== "ready" || !this.#active) {
      return Promise.reject(new CoreProtocolError("channel-closed", "Core is not ready"));
    }
    return this.#active.session.ping(this.deadlineMs);
  }

  windowsQuery(operation: CoreWindowsQueryParams["operation"], drive: string | undefined, deadlineMs: number): Promise<string | null> {
    if (this.#state !== "ready" || !this.#active) {
      return Promise.reject(new CoreProtocolError("channel-closed", "Core is not ready"));
    }
    return this.#active.session.windowsQuery(operation, drive, deadlineMs);
  }

  async windowsProfile(epoch: number, operation: "reserve" | "resume" | "confirm"): Promise<void> {
    if (!this.windowsConfigurationRoot || this.#state !== "ready" || epoch !== this.#epoch || !this.#active) {
      throw new CoreProtocolError("channel-closed", "Profile owner changed");
    }
    const active = this.#active;
    const next = active.profile === "reserved" ? "confirm" : this.#canResumeProfile ? "resume" : "reserve";
    if (active.profile === "pending" || active.profile === "held" || operation !== next) {
      throw new CoreProtocolError("channel-closed", "Invalid profile transition");
    }
    active.profile = "pending";
    try {
      await active.session.windowsProfile(operation, this.deadlineMs);
    } catch (error) {
      // A replacement can encounter the previous writer while its connection drains.
      if (operation === "resume") active.profile = "unbound";
      throw error;
    }
    if (this.#state !== "ready" || this.#active !== active) {
      throw new CoreProtocolError("channel-closed", "Profile owner changed");
    }
    active.profile = operation === "confirm" ? "held" : "reserved";
    if (operation === "confirm") this.#canResumeProfile = true;
  }

  async sendUploadPart(epoch: number, transaction: string, index: number, part: string, signal: AbortSignal, scratch?: Buffer): Promise<Buffer> {
    if (this.#state !== "ready" || epoch !== this.#epoch || this.#active?.profile !== "held") {
      throw new CoreProtocolError("channel-closed", "Upload owner changed");
    }
    return this.#active.transport.sendUploadPart(transaction, index, part, signal, scratch);
  }

  sessionTurn(epoch: number, sessionId: string, ticket: number): Promise<number> {
    return this.#control(epoch, session => session.sessionTurn(sessionId, ticket, this.deadlineMs));
  }

  sessionLocalApi(epoch: number, operation: CoreWindowsLocalApiOperation, digest: string): Promise<boolean> {
    return this.#control(epoch, session => session.sessionLocalApi(operation, digest, this.deadlineMs));
  }

  sessionRemoteTurn(epoch: number, operation: CoreWindowsRemoteTurnOperation, binding: string, ticket: number): Promise<number | null> {
    return this.#control(epoch, session => session.sessionRemoteTurn(operation, binding, ticket, this.deadlineMs));
  }

  sessionPolicy(epoch: number, evidence: string): Promise<string> {
    return this.#control(epoch, session => session.sessionPolicy(evidence, this.deadlineMs));
  }

  async #control<T>(epoch: number, call: (session: CoreSession) => Promise<T>): Promise<T> {
    const active = this.#active;
    if (!this.sessionControl || this.#state !== "ready" || epoch !== this.#epoch || !active ||
        (this.windowsConfigurationRoot !== undefined && active.profile !== "held")) {
      throw new CoreProtocolError("channel-closed", "Session control unavailable");
    }
    const result = await call(active.session);
    if (this.#state !== "ready" || this.#active !== active) throw new CoreProtocolError("channel-closed", "Session control changed");
    return result;
  }

  async windowsTurn(epoch: number, sessionId: string, ticket: number): Promise<number> {
    if (this.#state !== "ready" || epoch !== this.#epoch || this.#active?.profile !== "held") {
      throw new CoreProtocolError("channel-closed", "Turn owner unavailable");
    }
    return this.#active.session.windowsTurn(sessionId, ticket, this.deadlineMs);
  }

  async windowsLocalApi(epoch: number, operation: CoreWindowsLocalApiOperation, digest: string): Promise<boolean> {
    const active = this.#active;
    if (this.#state !== "ready" || epoch !== this.#epoch || active?.profile !== "held") {
      throw new CoreProtocolError("channel-closed", "Local API owner unavailable");
    }
    const accepted = await active.session.windowsLocalApi(operation, digest, this.deadlineMs);
    if (this.#state !== "ready" || this.#active !== active) throw new CoreProtocolError("channel-closed", "Local API owner changed");
    return accepted;
  }

  async windowsRemoteTurn(epoch: number, operation: CoreWindowsRemoteTurnOperation, binding: string, ticket: number): Promise<number | null> {
    const active = this.#active;
    if (this.#state !== "ready" || epoch !== this.#epoch || active?.profile !== "held") {
      throw new CoreProtocolError("channel-closed", "Remote turn owner unavailable");
    }
    const issued = await active.session.windowsRemoteTurn(operation, binding, ticket, this.deadlineMs);
    if (this.#state !== "ready" || this.#active !== active) throw new CoreProtocolError("channel-closed", "Remote turn owner changed");
    return issued;
  }

  windowsSessionSearch(epoch: number, request: string): Promise<string> {
    return this.#sessionIndex("windowsSessionSearch", epoch, request);
  }

  windowsSessionIndex(epoch: number, request: string): Promise<string> {
    return this.#sessionIndex("windowsSessionIndex", epoch, request);
  }

  async #sessionIndex(method: "windowsSessionSearch" | "windowsSessionIndex", epoch: number, request: string): Promise<string> {
    if (this.#state !== "ready" || epoch !== this.#epoch || this.#active?.profile !== "held") {
      throw new CoreProtocolError("channel-closed", "Search owner unavailable");
    }
    return this.#active.session[method](request, this.deadlineMs);
  }

  async windowsPolicy(epoch: number, evidence: string): Promise<string> {
    if (this.#state !== "ready" || epoch !== this.#epoch || this.#active?.profile !== "held") {
      throw new CoreProtocolError("channel-closed", "Policy owner changed");
    }
    return this.#active.session.windowsPolicy(evidence, this.deadlineMs);
  }

  windowsConfiguration(epoch: number, params: CoreWindowsConfigurationParams): Promise<CoreWindowsConfigurationResult> {
    if (!this.windowsConfigurationRoot || this.#state !== "ready" || this.#epoch !== epoch || !this.#active) {
      return Promise.reject(new CoreProtocolError("channel-closed", "Configuration owner changed"));
    }
    if (this.#active.profile !== "held") return Promise.resolve({ transaction: params.transaction, status: "refused" });
    return this.#active.session.windowsConfiguration(params);
  }

  beginShutdown(): void {
    const active = this.#active;
    if (!this.shared && active?.session.sessionControlOnly) {
      active.shutdownRemaining ??= active.session.limitControlWait(Math.min(this.deadlineMs, CONTROL_ONLY_SHUTDOWN_MS));
    }
  }

  shutdown(): Promise<void> {
    this.beginShutdown();
    this.#shutdown ??= this.#stop();
    return this.#shutdown;
  }

  async #stop(): Promise<void> {
    const ready = this.#state === "ready";
    this.#state = "stopping";
    const active = this.#active;
    try {
      if (active) {
        if (!ready && active.shutdownRemaining) throw new CoreProtocolError("peer-lost", "Core lost during shutdown");
        const deadlineMs = active.shutdownRemaining?.() ?? this.deadlineMs;
        active.armDeadline(deadlineMs);
        if (ready) await active.session.shutdown(deadlineMs);
        else active.session.close();
        const code = await active.closed;
        if (ready && code !== 0) throw new CoreProtocolError("peer-lost", "Core shutdown failed");
        if (ready) this.#record("shutdown");
      }
    } catch (error) {
      if (ready || active?.shutdownRemaining) this.#record("shutdown-failed");
      throw error;
    } finally {
      await active?.closed;
      this.#active = undefined;
      this.#state = "stopped";
    }
  }
}
