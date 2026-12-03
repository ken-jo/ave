import { once } from "node:events";
import { dirname, win32 } from "node:path";
import { windowsCommandLine } from "../shared/windows-command-line.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { stripExtendedPathPrefix } from "./sandbox-path-spelling.js";
import type { WindowsLaunchPathIdentity } from "./windows-extension-trust.js";
import type { Duplex, Readable, Writable } from "node:stream";
import { retainUnterminatedChildProcess, spawnManaged } from "../main/managed-child-processes.js";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { commitUnderAdmission } from "../shared/admission-commit.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { MxcProcessCleanupError, MxcProcessContractError } from "./mxc-extension-errors.js";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_WIDE_UNITS = 32_767;

interface WindowsExactImageRequest {
  readonly image: WindowsLaunchPathIdentity;
  readonly cwd: WindowsLaunchPathIdentity;
  readonly scripts: readonly WindowsLaunchPathIdentity[];
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

export function captureWindowsLaunchPath(path: string, kind: "file" | "dir"): WindowsLaunchPathIdentity {
  if (process.platform !== "win32" || !win32.isAbsolute(path)) throw refused();
  const entry = admitWindowsLookupPaths([path], "mxc-launch").get(path);
  if (entry?.kind !== kind || entry.identity === null) throw refused();
  const target = win32.normalize(stripExtendedPathPrefix(entry.target));
  if (!/^[A-Za-z]:\\/u.test(target)) throw refused();
  const resolved = target === win32.parse(target).root ? target : target.replace(/\\+$/u, "");
  return { path: resolved, ...entry.identity };
}

function number(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function wide(value: string, environment = false): readonly Buffer[] {
  if (!value.length || value.length > MAX_WIDE_UNITS || (!environment && value.includes("\0"))) throw refused();
  return [number(value.length), Buffer.from(value, "utf16le")];
}

function pathRecord(entry: WindowsLaunchPathIdentity): readonly Buffer[] {
  if (!/^0x[\da-f]{1,16}$/iu.test(entry.volumeSerial) || !/^0x[\da-f]{32}$/iu.test(entry.fileId)) throw refused();
  const volume = Buffer.alloc(8);
  volume.writeBigUInt64LE(BigInt(entry.volumeSerial));
  return [...wide(entry.path), volume, Buffer.from(entry.fileId.slice(2), "hex").reverse()];
}

function encodeWindowsExactImageRequest(request: WindowsExactImageRequest): Buffer {
  const environment = new Map<string, string>();
  for (const [name, value] of Object.entries(request.environment)) {
    const key = name.toUpperCase();
    if (!name || /[=\0]/u.test(name) || value.includes("\0") || environment.has(key)) throw refused();
    environment.set(key, `${name}=${value}`);
  }
  if (request.scripts.length > 64) throw refused();
  const values = [...environment.keys()].sort().map(key => environment.get(key));
  const body = Buffer.concat([
    ...pathRecord(request.image), ...pathRecord(request.cwd), number(request.scripts.length), ...request.scripts.flatMap(pathRecord),
    ...wide(windowsCommandLine(request.image.path, request.args)), ...wide(`${values.join("\0")}\0\0`, true),
  ]);
  if (body.length > MAX_FRAME_BYTES) throw refused();
  return Buffer.concat([Buffer.from("AVC1"), number(body.length), body]);
}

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

type ExactOutcome = { readonly kind: "verified"; readonly code: number } | { readonly kind: "unconfirmed" };

export interface WindowsExactImageProcess {
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exit: Promise<ExactOutcome>;
  stop(): Promise<ExactOutcome>;
}

export function exactImageTransport(process: WindowsExactImageProcess) {
  const verified = (outcome: ExactOutcome) => {
    if (outcome.kind !== "verified") throw new MxcProcessCleanupError("Windows extension job termination is unverified");
    return { exitCode: outcome.code, timedOut: false };
  };
  return {
    id: process.pid, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
    completion: process.exit.then(verified),
    async dispose(): Promise<void> { verified(await process.stop()); },
  };
}

export function exactImageHolder(process: WindowsExactImageProcess) {
  const transport = exactImageTransport(process);
  return { process: transport, confinement: "unconfined" as const, release: transport.dispose };
}

export type WindowsExactImageHolder = ReturnType<typeof exactImageHolder>;

interface WindowsExactImageAdmission {
  readonly signal: AbortSignal;
  readonly lifetimeSignal?: AbortSignal;
  readonly create: () => WindowsExactImageRequest;
  readonly assertCreate?: () => void;
  readonly assertResume: () => void;
}

const LABEL = "windows:exact-image";
const UNCONFIRMED: ExactOutcome = Object.freeze({ kind: "unconfirmed" });

function refused(): Error {
  return new MxcProcessContractError("Exact managed launch was refused");
}

/** The launch route owns the lease until the launcher proves the job empty. */
export async function startWindowsExactImage(admission: WindowsExactImageAdmission): Promise<WindowsExactImageProcess> {
  const { signal } = admission;
  signal.throwIfAborted();
  if (process.platform !== "win32") throw refused();
  const launcher = resolveWindowsJobLauncher();
  const child = spawnManaged(launcher, ["--hold-exact-image-v1"], {
    cwd: dirname(launcher), env: buildSafeChildEnv(),
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
  }, { label: LABEL });
  const streams: readonly unknown[] = child.stdio;
  const [owner, stdout, stderr, stdin, report, control] = streams as [Duplex, Readable, Readable, Writable, Readable, Writable];
  const closed = once(child, "exit").then(([code]) => code as number | null, () => null);
  const stopped = new AbortController();
  const onError = (error: Error): void => stopped.abort(error);
  for (const stream of [owner, stdin, report, control]) stream.on("error", onError);
  child.on("error", onError);
  const stop = (): void => {
    owner.destroy();
    control.destroy();
    stopRequested.abort();
  };
  const stopRequested = new AbortController();
  signal.addEventListener("abort", stop, { once: true });
  let pid = 0;
  let empty: number | undefined;
  const read = async (deadline: AbortSignal): Promise<number> => {
    const wire = await readVerdictBytes(report, 16, deadline);
    if (wire.subarray(0, 4).toString() !== "AVX1") throw refused();
    const kind = wire.readUInt32LE(4);
    const reportedPid = wire.readUInt32LE(8);
    const code = wire.readUInt32LE(12);
    if (kind === 2 && pid === 0 && reportedPid !== 0 && code === 0) pid = reportedPid;
    else if (kind === 4 && (reportedPid === pid || pid === 0)) empty = code;
    else if (kind === 1 ? reportedPid !== 0 || code !== 0 : kind !== 3 || !pid || reportedPid !== pid || code !== 0) throw refused();
    return kind;
  };
  const finish = async (): Promise<ExactOutcome> => {
    signal.removeEventListener("abort", stop);
    admission.lifetimeSignal?.removeEventListener("abort", stop);
    const code = await raceWithTimeout(closed, TOOL_TIMEOUT_POLICY.windowsHoldStopMs, refused).catch(() => null);
    if (empty !== undefined && code === empty) return { kind: "verified", code };
    if (child.exitCode === null && child.signalCode === null) retainUnterminatedChildProcess(child, LABEL);
    return UNCONFIRMED;
  };
  const stopAndReap = async (): Promise<ExactOutcome> => {
    owner.destroy();
    control.destroy();
    const deadline = AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
    try {
      while (empty === undefined) await read(deadline);
    } catch {
      if (child.exitCode === null && child.signalCode === null) {
        retainUnterminatedChildProcess(child, LABEL);
        child.kill();
      }
    }
    return finish();
  };
  try {
    const deadline = AbortSignal.any([signal, stopped.signal, AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs)]);
    if ((await read(deadline)) !== 1) throw refused();
    commitUnderAdmission(() => {
      signal.throwIfAborted();
      if (control.destroyed || child.exitCode !== null || child.signalCode !== null) throw refused();
    }, () => {
      const frame = encodeWindowsExactImageRequest(admission.create());
      admission.assertCreate?.();
      control.write(frame);
    });
    if ((await read(deadline)) !== 2) throw refused();
    commitUnderAdmission(() => {
      signal.throwIfAborted();
      admission.assertResume();
      if (control.destroyed || child.exitCode !== null || child.signalCode !== null) throw refused();
    }, () => {
      control.write("AVR1");
    });
    if ((await read(deadline)) !== 3) throw refused();
    signal.removeEventListener("abort", stop);
    admission.lifetimeSignal?.addEventListener("abort", stop, { once: true });
    if (admission.lifetimeSignal?.aborted) stop();
    const exit = (async (): Promise<ExactOutcome> => {
      try {
        if ((await read(AbortSignal.any([stopped.signal, stopRequested.signal]))) === 4) return finish();
      } catch { /* Teardown still checks the private terminal record. */ }
      return stopAndReap();
    })();
    return { pid, stdin, stdout, stderr, exit, stop: () => { stop(); return exit; } };
  } catch (cause) {
    const outcome = await stopAndReap();
    if (outcome.kind === "unconfirmed") throw new MxcProcessCleanupError("Exact managed launch cleanup was not confirmed", { cause });
    throw new MxcProcessContractError("Exact managed launch was refused", { cause });
  }
}
