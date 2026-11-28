import { lstatSync, rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

export const OFFICE_GREETING_HEX = Buffer.from("InternalIPC::SendArguments\0").toString("hex");

interface PipeObservation {
  group: number | null;
  bytes: string;
  error?: string;
}

interface OfficeState {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export class OfficePipeReadinessError extends Error {
  constructor(readonly pipe: string, reason: string, readonly office: OfficeState,
    readonly observation?: PipeObservation) {
    super(`Office pipe ${pipe}: ${reason}; exit=${office.exitCode}, signal=${office.signal}, `
      + `stderr=${JSON.stringify(office.stderr)}, peerGroup=${observation?.group ?? "unknown"}, `
      + `bytes(hex)=${observation?.bytes ?? ""}, probeError=${observation?.error ?? ""}`);
    this.name = "OfficePipeReadinessError";
  }
}

export function prepareOfficePipeCleanup(pipe: string): () => void {
  if (lstatSync(pipe, { throwIfNoEntry: false }) !== undefined) {
    throw new OfficePipeReadinessError(pipe, "path already exists before launch", { exitCode: null, signal: null, stderr: "" });
  }
  return () => {
    if (lstatSync(pipe, { throwIfNoEntry: false })?.isSocket()) rmSync(pipe, { force: true });
  };
}

export async function waitForOfficePipe(options: {
  pipe: string;
  group: number;
  timeoutMs: number;
  office: () => OfficeState;
  probe: (remainingMs: number) => Promise<PipeObservation>;
}): Promise<void> {
  const deadline = performance.now() + options.timeoutMs;
  let observation: PipeObservation | undefined;
  for (;;) {
    const office = options.office();
    if (office.exitCode !== null || office.signal !== null) {
      throw new OfficePipeReadinessError(options.pipe, "office exited", office, observation);
    }
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) {
      throw new OfficePipeReadinessError(options.pipe, "greeting deadline exceeded", office, observation);
    }
    observation = await options.probe(remainingMs);
    if (observation.group === options.group && observation.bytes === OFFICE_GREETING_HEX) return;
    await delay(Math.min(50, remainingMs));
  }
}
