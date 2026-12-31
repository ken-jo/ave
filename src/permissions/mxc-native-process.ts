import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import type { MxcProcess } from "@microsoft/mxc-sdk/v1";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

import { MxcProcessContractError, MxcProcessCleanupError, MxcSupervisorLostError } from "./mxc-extension-errors.js";

type NativeProcess = Pick<MxcProcess, "id" | "standardInput" | "standardOutput" | "standardError" | "wait" | "kill" | "dispose" | "warnings">;
/** The SDK's own exit check and its 100 ms timer. Private in its types; `mxc-extension-process.test.ts` holds both. */
type ExitCheck = { poll(): void; stopPolling(): void };
type ProcessResult = Awaited<ReturnType<MxcProcess["wait"]>>;

/** The post-run cleanup warnings the pinned macOS library can raise. Each one means its processes were not confirmed gone. */
export const SEATBELT_CLEANUP_WARNINGS = [
  "Seatbelt: the process exited, but processes it started could not be terminated",
  "Seatbelt: the run kept starting processes after cleanup began",
  "Seatbelt: the process list kept growing while it was being read",
] as const;

/** Any post-run warning from the Seatbelt backend leaves cleanup unverified, including a phrase this list does not name. */
export function seatbeltCleanupUnverified(warnings: readonly string[]): boolean {
  return warnings.some((warning) => warning.startsWith("Seatbelt:"));
}

/** Lives only inside the dedicated native supervisor, never in the host process. */
export class MxcNativeProcess {
  readonly id: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly completion: Promise<ProcessResult>;
  private phase: "running" | "stopping" | "terminated" | "cleanup-failed" = "running";
  private cleanup: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly native: NativeProcess, private readonly cleanupTimeoutMs: number = TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs) {
    this.id = native.id;
    // Taking all three endpoints must precede wait, including on startup failure.
    let stdin: Writable, stdout: Readable, stderr: Readable;
    try {
      const input = native.standardInput, output = native.standardOutput, errors = native.standardError;
      if (!input || !output || !errors) throw new MxcProcessContractError("Native process requires all standard streams");
      stdin = input; stdout = output; stderr = errors;
    } catch (cause) {
      const failures: unknown[] = [cause];
      try { void native.wait().catch(() => {}); } catch (error) { failures.push(error); }
      try { native.kill(); } catch (error) { failures.push(error); }
      try { native.dispose(); } catch (error) { failures.push(error); }
      throw new MxcProcessContractError("Native stream attachment failed", { cause: new AggregateError(failures) });
    }
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    // Stream errors remain visible to consumers and cannot become unhandled events.
    for (const stream of [stdin, stdout, stderr]) stream.on("error", this.handleStreamError);
    let waiting: Promise<ProcessResult>;
    try {
      waiting = native.wait();
    } catch (cause) {
      const failures: unknown[] = [cause];
      try { native.kill(); } catch (error) { failures.push(error); }
      try { native.dispose(); } catch (error) { failures.push(error); }
      for (const stream of [stdin, stdout, stderr]) stream.off("error", this.handleStreamError);
      throw new MxcProcessContractError("Native process attachment failed", { cause: new AggregateError(failures) });
    }
    this.completion = waiting.then(
      (result) => {
        if (!Number.isInteger(result.exitCode) || typeof result.timedOut !== "boolean") {
          throw new MxcProcessContractError("Invalid native process completion");
        }
        if (this.phase !== "cleanup-failed") this.phase = "terminated";
        return result;
      },
    ).catch((cause: unknown) => {
      this.phase = "cleanup-failed";
      if (cause instanceof MxcProcessContractError) throw cause;
      throw new MxcSupervisorLostError("Native process termination is unverified", { cause });
    });
    // Keep the rejection observed even before the forwarding loop attaches.
    void this.completion.catch(() => {});
  }

  get state(): string { return this.phase; }
  get warnings(): readonly string[] { return this.native.warnings; }

  /**
   * Called when both output streams have ended: the process is normally gone, so the SDK's exit check and its cleanup
   * run now instead of at its next 100 ms tick. A process that closed its output and still runs keeps that tick.
   */
  async checkExitNow(): Promise<void> {
    const check = this.native as unknown as ExitCheck;
    for (let delayMs = 1; this.phase === "running" && delayMs < 64; delayMs *= 2) {
      // Each check sets the next timer itself, so the pending one goes first.
      check.stopPolling();
      check.poll();
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  /** Resolves only after terminal settlement, output drain and successful disposal. */
  dispose(options: { drainOutput?: boolean } = {}): Promise<void> {
    this.cleanup ??= this.stop(options.drainOutput !== false);
    return this.cleanup;
  }

  private readonly handleStreamError = (): void => {
    void this.dispose().catch(() => {});
  };

  private async stop(drainOutput: boolean): Promise<void> {
    const failures: unknown[] = [];
    const terminal = this.phase === "terminated";
    if (!terminal) this.phase = "stopping";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Teardown drains bounded native pipe buffers even when the caller stopped reading.
      if (drainOutput) { this.stdout.resume(); this.stderr.resume(); }
      const drained = Promise.all([
        finished(this.stdout, { cleanup: true }),
        finished(this.stderr, { cleanup: true }),
      ]);
      void drained.catch(() => {});
      this.stdin.end();
      if (!terminal) this.native.kill();
      await Promise.race([
        Promise.all([this.completion, drained]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new MxcProcessCleanupError("Native process cleanup deadline exceeded")),
            this.cleanupTimeoutMs);
        }),
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      clearTimeout(timer);
      // dispose can reject wait asynchronously; completion already has a rejection observer.
      if (!this.disposed) {
        this.disposed = true;
        try { this.native.dispose(); } catch (error) { failures.push(error); }
      }
    }
    if (failures.length) {
      this.phase = "cleanup-failed";
      throw new MxcProcessCleanupError("Native process cleanup is unverified", { cause: new AggregateError(failures) });
    }
    this.phase = "terminated";
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.off("error", this.handleStreamError);
  }
}
