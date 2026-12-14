import { spawn } from "node:child_process";
import {
  WindowsBootPathFactsState, type WindowsBootPathFactsFailure, type WindowsBootPathFactsRequest,
  type WindowsBootPathFactsResult, type WindowsBootPathFactsWorkerData,
} from "../shared/windows-boot-path-facts.js";
import {
  isWindowsPathKindHelperUnavailable, WindowsPathKindHelperMissingError, withWindowsPathKindHelper,
} from "./windows-path-kind-launcher.js";

const REPLY_ID_BYTES = 8;
const REPLY_PREFIX_BYTES = REPLY_ID_BYTES + 1;

function errno(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]{1,31}$/u.test(code) ? code : undefined;
}

function verifierFailure(error: unknown): WindowsBootPathFactsFailure {
  if (error instanceof WindowsPathKindHelperMissingError) return { kind: "missing" };
  // The verifier marks only errors whose messages are already safe to surface.
  if (error instanceof Error && isWindowsPathKindHelperUnavailable(error)) return { kind: "verifier", message: error.message, code: errno(error) };
  return { kind: "verifier" };
}

function launchFailure(error: unknown): WindowsBootPathFactsFailure {
  const code = errno(error);
  if (code === "ENOBUFS") return { kind: "overflow" };
  return code === undefined ? { kind: "framing" } : { kind: "launch", code };
}

export function serveWindowsBootPathFacts({ port, resourcePath, jobName, state }: WindowsBootPathFactsWorkerData): void {
  const { waiting, replied, closed } = WindowsBootPathFactsState;
  let child: ReturnType<typeof start>;
  let pending: WindowsBootPathFactsRequest | undefined;
  let chunks: Buffer[] = [];
  let size = 0;
  let stopped = false;

  function finish(result: WindowsBootPathFactsResult): void {
    const request = pending;
    pending = undefined;
    chunks = [];
    size = 0;
    if (!request) return;
    port.postMessage({ ...result, id: request.id });
    Atomics.compareExchange(state, 0, waiting, replied);
    Atomics.notify(state, 0);
  }

  function stop(failure: WindowsBootPathFactsFailure): void {
    if (stopped) return;
    stopped = true;
    finish(failure);
    Atomics.store(state, 0, closed);
    Atomics.notify(state, 0);
    child?.stdin.destroy();
    port.close();
  }

  function receive(chunk: Buffer): void {
    if (!pending) {
      stop({ kind: "framing" });
      return;
    }
    size += chunk.length;
    if (size > pending.maxBytes + REPLY_PREFIX_BYTES) {
      stop({ kind: "overflow" });
      return;
    }
    chunks.push(chunk);
    const newline = chunk.indexOf(0x0a);
    if (newline < 0) return;
    if (newline !== chunk.length - 1 || size < REPLY_PREFIX_BYTES + 2) {
      stop({ kind: "framing" });
      return;
    }
    const bytes = Buffer.concat(chunks, size);
    const expectedId = pending.id.toString(16).padStart(REPLY_ID_BYTES, "0");
    const status = bytes.readUInt8(REPLY_ID_BYTES) - 0x30;
    if (bytes.toString("latin1", 0, REPLY_ID_BYTES) !== expectedId || status < 0 || status > 5
      || (status !== 0 && size !== REPLY_PREFIX_BYTES + 2) || bytes[size - 2] !== 0x0d) {
      stop({ kind: "framing" });
      return;
    }
    finish(status === 0 ? { kind: "facts", bytes: bytes.subarray(REPLY_PREFIX_BYTES) } : { kind: "exit", status });
  }

  function start() {
    // Repeat verification here so a delayed spawn still runs under the image lock.
    const running = withWindowsPathKindHelper(helper => {
      if (Atomics.load(state, 0) === closed) return undefined;
      try {
        return spawn(helper, ["--boot-path-facts", jobName], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      } catch (error) {
        stop(launchFailure(error));
        return undefined;
      }
    }, resourcePath);
    if (!running) return undefined;
    running.on("error", error => stop(running.pid === undefined ? launchFailure(error) : { kind: "framing" }));
    running.on("close", (status, signal) => stop(status === 0 && signal === null ? { kind: "framing" } : { kind: "exit", status, signal }));
    // A broken pipe may precede the process exit. Keep the actual exit status
    // if the process has exited, otherwise the caller's current deadline applies.
    running.stdin.on("error", () => {});
    running.stdout.on("error", () => {});
    running.stdout.on("data", receive);
    return running;
  }

  port.on("close", () => stop({ kind: "framing" }));
  port.on("message", (request: WindowsBootPathFactsRequest) => {
    if (stopped || Atomics.load(state, 0) === closed) return;
    if (pending) {
      stop({ kind: "framing" });
      return;
    }
    pending = request;
    try {
      child ??= start();
    } catch (error) {
      stop(verifierFailure(error));
    }
    child?.stdin.write(request.frame);
  });
}
