import { once } from "node:events";
import type { Duplex, Readable, Writable } from "node:stream";
import { retainUnterminatedChildProcess, spawnManaged } from "../main/managed-child-processes.js";
import { resolveWindowsJobLauncher } from "../main/windows-job-launcher.js";
import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { commitUnderAdmission } from "../shared/admission-commit.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import { encodeMxcExactImageRequest, type MxcExactImageRequest } from "./mxc-exact-image-request.js";
import { readMxcNativeBytes } from "./mxc-held-read.js";

type ExactOutcome = { readonly kind: "verified"; readonly code: number } | { readonly kind: "unconfirmed" };

export interface MxcExactImageProcess {
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exit: Promise<ExactOutcome>;
  stop(): Promise<ExactOutcome>;
}

interface MxcExactImageAdmission {
  readonly signal: AbortSignal;
  readonly create: () => MxcExactImageRequest;
  readonly assertResume: () => void;
  readonly release: () => Promise<void>;
}

const LABEL = "mxc:exact-image";
const UNCONFIRMED: ExactOutcome = Object.freeze({ kind: "unconfirmed" });
const quarantined = new Set<MxcExactImageAdmission>();

function refused(): Error {
  return new MxcProcessContractError("Exact managed launch was refused");
}

/** The launch route owns the lease until the launcher proves the job empty. */
export async function startMxcExactImage(admission: MxcExactImageAdmission): Promise<MxcExactImageProcess> {
  const { signal } = admission;
  signal.throwIfAborted();
  const child = spawnManaged(resolveWindowsJobLauncher(), ["--hold-exact-image-v1"], {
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
    const wire = await readMxcNativeBytes(report, 16, deadline);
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
    const code = await raceWithTimeout(closed, TOOL_TIMEOUT_POLICY.windowsHoldStopMs, refused).catch(() => null);
    if (empty !== undefined && code === empty) {
      try {
        await admission.release();
        return { kind: "verified", code };
      } catch { /* An uncertain lease disposal also quarantines the attempt. */ }
    }
    if (child.exitCode === null && child.signalCode === null) retainUnterminatedChildProcess(child, LABEL);
    quarantined.add(admission);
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
      control.write(encodeMxcExactImageRequest(admission.create()));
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
    const exit = (async (): Promise<ExactOutcome> => {
      try {
        if ((await read(AbortSignal.any([stopped.signal, stopRequested.signal]))) === 4) return finish();
      } catch { /* Teardown still checks the private terminal record. */ }
      return stopAndReap();
    })();
    return { pid, stdin, stdout, stderr, exit, stop: () => { stop(); return exit; } };
  } catch (cause) {
    const outcome = await stopAndReap();
    throw new MxcProcessContractError(outcome.kind === "verified"
      ? "Exact managed launch was refused" : "Exact managed launch cleanup was not confirmed", { cause });
  }
}
