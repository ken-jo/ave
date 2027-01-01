import { once } from "node:events";
import { win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { retainUnterminatedChildProcess, spawnManaged } from "../main/managed-child-processes.js";
import { resolveWindowsJobLauncher, withWindowsJobImage } from "../main/windows-job-launcher.js";
import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { commitUnderAdmission } from "../shared/admission-commit.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import type { WindowsExtensionAttempt } from "./windows-extension-lifecycle.js";
import { MxcProcessCleanupError, MxcProcessContractError, WindowsExtensionDefinitionChangedError } from "./mxc-extension-errors.js";
import { killChild } from "../shared/process-signal.js";

function readVerdictBytes(stream: Readable, size: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off("readable", read);
      stream.off("close", closed);
      stream.off("end", closed);
      signal.removeEventListener("abort", closed);
    };
    const closed = () => { cleanup(); reject(refused()); };
    const read = () => {
      if (signal.aborted) return closed();
      const bytes: unknown = stream.read(size);
      if (Buffer.isBuffer(bytes) && bytes.length === size) { cleanup(); resolve(bytes); }
      else if (bytes !== null || stream.readableEnded || stream.destroyed) closed();
    };
    stream.on("readable", read);
    stream.on("close", closed);
    stream.on("end", closed);
    signal.addEventListener("abort", closed, { once: true });
    read();
  });
}

type WindowsExtensionJobOutcome = { readonly kind: "verified"; readonly code: number } | { readonly kind: "unconfirmed" };

export interface WindowsExtensionJob {
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exit: Promise<WindowsExtensionJobOutcome>;
  stop(): Promise<WindowsExtensionJobOutcome>;
}

export function windowsExtensionJobTransport(process: WindowsExtensionJob) {
  const verified = (outcome: WindowsExtensionJobOutcome) => {
    if (outcome.kind !== "verified") throw new MxcProcessCleanupError("Windows extension job termination is unverified");
    return { exitCode: outcome.code, timedOut: false };
  };
  return {
    id: process.pid, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
    completion: process.exit.then(verified),
    async dispose(): Promise<void> { verified(await process.stop()); },
  };
}

export function windowsExtensionJobHolder(process: WindowsExtensionJob) {
  const transport = windowsExtensionJobTransport(process);
  return { process: transport, confinement: "unconfined" as const, release: transport.dispose };
}

export type WindowsExtensionJobHolder = ReturnType<typeof windowsExtensionJobHolder>;

interface WindowsExtensionJobStart {
  readonly image: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly lifetimeSignal?: AbortSignal;
  readonly beforeCreate?: () => Promise<void>;
  readonly remember?: (assertReady: () => void, create: () => void) => Promise<void>;
  readonly assertCreate: () => void;
  readonly attempt: WindowsExtensionAttempt;
  /** Defaults to the host route. */
  readonly route?: "legacy";
}

const LABEL = "windows:extension-job";
const UNCONFIRMED: WindowsExtensionJobOutcome = Object.freeze({ kind: "unconfirmed" });

function refused(): Error {
  return new MxcProcessContractError("Managed Windows extension launch was refused");
}

/** The launcher's stdin carries one create instruction, then keeps the kill-on-close job alive. */
export async function startWindowsExtensionJob(input: WindowsExtensionJobStart): Promise<WindowsExtensionJob> {
  if (process.platform !== "win32" || !win32.isAbsolute(input.image) || !win32.isAbsolute(input.cwd)) throw refused();
  input.signal.throwIfAborted();
  input.lifetimeSignal?.throwIfAborted();
  const target = { executable: resolveWindowsJobLauncher(), args: ["--extension-stdio-v2", input.image, ...input.args] };
  const child = withWindowsJobImage(target, true, command => spawnManaged(command.executable, command.args, {
    cwd: input.cwd, env: input.environment, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  }, { label: LABEL }));
  const streams: readonly unknown[] = child.stdio;
  const [owner, stdout, stderr, stdin, report] = streams as [Writable, Readable, Readable, Writable, Readable];
  const closed = once(child, "exit").then(([code]) => code as number | null, () => null);
  const stopping = new AbortController();
  const stop = () => { owner.destroy(); stopping.abort(); };
  for (const stream of [owner, stdin, report]) stream.on("error", stop);
  child.on("error", stop);
  input.signal.addEventListener("abort", stop, { once: true });

  let ready = false;
  let instructed = false;
  let reportExit!: (outcome: WindowsExtensionJobOutcome) => void;
  const exitEvidence = new Promise<WindowsExtensionJobOutcome>(resolve => { reportExit = resolve; });
  let pid = 0;
  let empty: number | undefined;
  const read = async (signal: AbortSignal): Promise<void> => {
    const wire = await readVerdictBytes(report, 16, signal);
    const kind = wire.readUInt32LE(4);
    const reportedPid = wire.readUInt32LE(8);
    const code = wire.readUInt32LE(12);
    if (wire.subarray(0, 4).toString() !== "AVJ1") throw refused();
    if (kind === 3 && !ready && reportedPid === 0 && code === 0) ready = true;
    else if (kind === 1 && instructed && pid === 0 && reportedPid !== 0 && code === 0) pid = reportedPid;
    else if (kind === 2 && reportedPid === pid) empty = code;
    else throw refused();
  };
  const finish = async (): Promise<WindowsExtensionJobOutcome> => {
    input.signal.removeEventListener("abort", stop);
    input.lifetimeSignal?.removeEventListener("abort", stop);
    const code = await raceWithTimeout(closed, TOOL_TIMEOUT_POLICY.windowsHoldStopMs, refused).catch(() => null);
    if (empty !== undefined && code === empty) return { kind: "verified", code };
    if (child.exitCode === null && child.signalCode === null) {
      retainUnterminatedChildProcess(child, LABEL);
      killChild(child);
    }
    return UNCONFIRMED;
  };
  const stopAndReap = async (): Promise<WindowsExtensionJobOutcome> => {
    stop();
    const deadline = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
    try {
      while (empty === undefined) await read(deadline);
    } catch { /* A missing terminal record leaves the job unconfirmed. */ }
    return finish();
  };
  try {
    const deadline = AbortSignal.any([input.signal, stopping.signal, AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs),
      ...(input.lifetimeSignal ? [input.lifetimeSignal] : [])]);
    await read(deadline);
    if (!ready) throw refused();
    if (input.beforeCreate) {
      deadline.throwIfAborted();
      if (!owner.writable || owner.destroyed) throw refused();
      await input.beforeCreate();
    }
    const assertReady = () => {
      deadline.throwIfAborted();
      if (!owner.writable || owner.destroyed) throw refused();
    };
    const commit = () => commitUnderAdmission(assertReady, () => {
      const create = () => { instructed = true; owner.write("AVJC"); };
      input.attempt.commitCreate({
        route: input.route ?? "host", create, authorize: input.assertCreate,
        bindExit: () => exitEvidence.then(outcome => outcome.kind === "verified" ? "verified" : "unconfirmed"),
      });
    });
    if (input.remember) await input.remember(assertReady, commit);
    else commit();
    await read(deadline);
    if (pid === 0) throw refused();
    input.signal.throwIfAborted();
    input.signal.removeEventListener("abort", stop);
    input.lifetimeSignal?.addEventListener("abort", stop, { once: true });
    if (input.lifetimeSignal?.aborted) stop();
    const exit = (async () => {
      try {
        await read(stopping.signal);
        if (empty !== undefined) return finish();
      } catch { /* A stop still requires the private terminal record. */ }
      return stopAndReap();
    })();
    void exit.then(reportExit, () => reportExit(UNCONFIRMED));
    const stopJob = () => { stop(); return exit; };
    return { pid, stdin, stdout, stderr, exit, stop: () => input.attempt ? input.attempt.stop(stopJob) : stopJob() };
  } catch (cause) {
    const outcome = await stopAndReap();
    reportExit(outcome);
    if (!instructed && cause instanceof WindowsExtensionDefinitionChangedError) throw cause;
    if (outcome.kind === "unconfirmed") throw new MxcProcessCleanupError("Windows extension job cleanup was not confirmed", { cause });
    throw new MxcProcessContractError("Managed Windows extension launch was refused", { cause });
  }
}
