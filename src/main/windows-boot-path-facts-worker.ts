import { windowsBootPathFactsPipe } from "../shared/windows-boot-path-facts-job.js";
import {
  WindowsBootPathFactsState, type WindowsBootPathFactsFailure, type WindowsBootPathFactsRequest,
  type WindowsBootPathFactsResult, type WindowsBootPathFactsWorkerData, type WindowsBootPathFactsCommand,
} from "../shared/windows-boot-path-facts.js";
const REPLY_ID_BYTES = 8;
const REPLY_PREFIX_BYTES = REPLY_ID_BYTES + 1;
const STARTUP_FRAME = Buffer.from("AVBF1\r\n");

export function serveWindowsBootPathFacts({ port, handles, state, runtime }: WindowsBootPathFactsWorkerData): void {
  const { waiting, replied, closed } = WindowsBootPathFactsState;
  let pipe: ReturnType<typeof windowsBootPathFactsPipe> | undefined;
  let ready = false;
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
    const bytes = Buffer.concat(chunks, size);
    if (newline !== chunk.length - 1 || size < REPLY_PREFIX_BYTES + 2) {
      stop({ kind: "invalid-reply", bytes });
      return;
    }
    const expectedId = pending.id.toString(16).padStart(REPLY_ID_BYTES, "0");
    const status = bytes.readUInt8(REPLY_ID_BYTES) - 0x30;
    if (status < 0 || status > 5
      || (status !== 0 && size !== REPLY_PREFIX_BYTES + 2) || bytes[size - 2] !== 0x0d
      || bytes.toString("latin1", 0, REPLY_ID_BYTES) !== expectedId) {
      stop({ kind: "invalid-reply", bytes });
      return;
    }
    finish(status === 0 ? { kind: "facts", bytes: bytes.subarray(REPLY_PREFIX_BYTES) } : { kind: "native-refusal", status });
  }

  function handshake(channel: ReturnType<typeof windowsBootPathFactsPipe>): void {
    let offset = 0;
    while (offset < STARTUP_FRAME.length) {
      const bytes = channel.read(STARTUP_FRAME.length - offset);
      if (!bytes.length || !bytes.equals(STARTUP_FRAME.subarray(offset, offset + bytes.length))) {
        throw new Error("Invalid Windows path facts startup frame");
      }
      offset += bytes.length;
    }
  }

  port.on("message", (request: WindowsBootPathFactsCommand) => {
    if (request === "retire") {
      const drain = pipe?.drained();
      if (drain) void drain.then(() => port.close());
      else port.close();
      return;
    }
    if (stopped || Atomics.load(state, 0) === closed) return;
    if (pending) {
      stop({ kind: "framing" });
      return;
    }
    pending = request;
    try {
      pipe ??= windowsBootPathFactsPipe(handles);
      if (!ready) {
        handshake(pipe);
        ready = true;
      }
      if (Atomics.load(state, 0) === closed || performance.now() >= request.deadline) {
        stop({ kind: "timeout" });
        return;
      }
      if (pipe.write(request.frame)) {
        while (pending) {
          const bytes = pipe.read();
          if (!bytes.length) break;
          receive(bytes);
        }
        if (!pending) return;
      }
      // EOF before a complete runtime reply leaves the CLI to observe the request.
      if (runtime) {
        stop({ kind: "framing" });
        return;
      }
      const status = pipe.exitStatus(request.deadline);
      stop(status === 0
        ? { kind: "invalid-reply", bytes: Buffer.concat(chunks, size) }
        : { kind: "exit", status });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      stop({ kind: !ready ? "startup" : code === "ETIMEDOUT" ? "timeout" : "framing" });
    }
  });
}
