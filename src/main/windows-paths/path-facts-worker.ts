import { decodeWindowsNativeReply } from "../../shared/windows-native-host.js";
import { commitConfigurationRename } from "../../shared/ave-home-configuration-rename.js";
import { openConfigurationRead } from "../../shared/windows-paths/configuration-read.js";
import { windowsBootPathFactsPipe } from "./path-facts-job.js";
import {
  WindowsBootPathFactsState, type WindowsConfigurationReadRequest, type WindowsConfigurationRenameRequest, type WindowsBootPathFactsFailure, type WindowsBootPathFactsRequest,
  type WindowsBootPathFactsResult, type WindowsBootPathFactsWorkerData, type WindowsBootPathFactsCommand,
} from "../../shared/windows-paths/protocol.js";
const REPLY_ID_BYTES = 8;
const REPLY_PREFIX_BYTES = REPLY_ID_BYTES + 1;
const STARTUP_FRAME = Buffer.from("AVBF1\r\n");
const DRIVE_STARTUP_FRAME = Buffer.from("AVDR1\r\n");
const DRIVE_HEADER_BYTES = 9;
const DRIVE_COMPLETION_BYTES = 8;

async function readConfiguration({ path, expected, deadline, reply }: WindowsConfigurationReadRequest): Promise<void> {
  try {
    if (performance.now() >= deadline) throw new DOMException("Configuration read timed out", "TimeoutError");
    const result = await openConfigurationRead(path, expected, deadline);
    try {
      reply.postMessage(result, [result.handle, result.bytes.buffer as ArrayBuffer]);
    } catch (error) {
      await result.handle.close();
      throw error;
    }
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    reply.postMessage({ error: message, code });
  } finally {
    reply.close();
  }
}

function renameConfiguration({ input, reply }: WindowsConfigurationRenameRequest): void {
  try {
    if (Atomics.load(input.claim, 0) !== 0 || !(performance.now() < input.deadline)) {
      throw Object.assign(new Error("Configuration rename expired"), { code: "ETIMEDOUT" });
    }
    commitConfigurationRename(input);
    reply.postMessage({ ok: true });
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    reply.postMessage({ error: message, code });
  } finally {
    reply.close();
  }
}

export function serveWindowsBootPathFacts(data: WindowsBootPathFactsWorkerData): void {
  if ("operation" in data) {
    if (data.operation === "rename-configuration") renameConfiguration(data);
    else data.reply.close();
    return;
  }
  const { port, handles, state, runtime, drive, inspection } = data;
  const { waiting, replied, starting, closed, startupFailed } = WindowsBootPathFactsState;
  let pipe: ReturnType<typeof windowsBootPathFactsPipe> | undefined;
  let ready = false;
  let pending: WindowsBootPathFactsRequest | undefined;
  let chunks: Buffer[] = [];
  let size = 0;
  let stopped = false;
  const magic = drive ? DRIVE_STARTUP_FRAME : STARTUP_FRAME;
  let driveHeader: Buffer | undefined;

  function finish(result: WindowsBootPathFactsResult): void {
    const request = pending;
    pending = undefined;
    chunks = [];
    driveHeader = undefined;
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
    if (drive) {
      if (size > pending.maxBytes + DRIVE_HEADER_BYTES + DRIVE_COMPLETION_BYTES) {
        stop({ kind: "overflow" });
        return;
      }
      chunks.push(chunk);
      if (size < DRIVE_HEADER_BYTES) return;
      driveHeader ??= Buffer.concat(chunks, DRIVE_HEADER_BYTES);
      const length = driveHeader.readUInt32LE(5);
      const status = driveHeader[4];
      const expected = DRIVE_HEADER_BYTES + length + DRIVE_COMPLETION_BYTES;
      if (driveHeader.readUInt32LE() !== pending.id || length > pending.maxBytes || size > expected
        || (status === 0 ? length < 3 : status !== 1 || length !== 0)) {
        stop({ kind: "framing" });
        return;
      }
      if (size < expected) return;
      const bytes = Buffer.concat(chunks, size);
      const end = DRIVE_HEADER_BYTES + length;
      if (bytes.toString("latin1", end, end + 4) !== "DONE" || bytes.readUInt32LE(end + 4) !== pending.id
        || pipe?.hasPendingOutput()) {
        stop({ kind: "framing" });
        return;
      }
      const payload = bytes.subarray(DRIVE_HEADER_BYTES, end);
      if (status === 0 && (payload.at(-2) !== 13 || payload.at(-1) !== 10
        || /[\r\n\0]/u.test(decodeWindowsNativeReply(payload.subarray(0, -2))))) {
        stop({ kind: "framing" });
        return;
      }
      finish(status === 0 ? { kind: "facts", bytes: payload } : { kind: "native-refusal", status: 1 });
      return;
    }
    chunks.push(chunk);
    const oversized = size > pending.maxBytes + REPLY_PREFIX_BYTES;
    const newline = chunk.indexOf(0x0a);
    if (!oversized && newline < 0) return;
    const expectedId = pending.id.toString(16).padStart(REPLY_ID_BYTES, "0");
    if (oversized) {
      const header = Buffer.concat(chunks, Math.min(size, REPLY_PREFIX_BYTES));
      const endsWithCrlf = newline === chunk.length - 1
        && (newline === 0 ? chunks.at(-2)?.at(-1) : chunk.at(-2)) === 0x0d;
      const canSplit = header.toString("latin1") === `${expectedId}0` && (newline < 0 || endsWithCrlf);
      stop({ kind: canSplit ? "overflow" : "framing" });
      return;
    }
    const bytes = Buffer.concat(chunks, size);
    if (newline !== chunk.length - 1 || size < REPLY_PREFIX_BYTES + 2) {
      stop({ kind: "invalid-reply", bytes });
      return;
    }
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
    while (offset < magic.length) {
      const bytes = channel.read(magic.length - offset);
      if (!bytes.length || !bytes.equals(magic.subarray(offset, offset + bytes.length))) {
        throw new Error("Invalid Windows path facts startup frame");
      }
      offset += bytes.length;
    }
  }

  // A drive generation advertises readiness only after its startup frame is verified.
  if (drive && Atomics.load(state, 0) === starting) {
    try {
      pipe = windowsBootPathFactsPipe(handles);
      handshake(pipe);
      ready = true;
      Atomics.compareExchange(state, 0, starting, replied);
    } catch {
      stopped = true;
      Atomics.compareExchange(state, 0, starting, startupFailed);
    } finally {
      Atomics.notify(state, 0);
    }
  }

  port.on("message", (request: WindowsBootPathFactsCommand) => {
    if (request === "retire") {
      const drain = pipe?.drained();
      if (drain) void drain.then(() => port.close());
      else port.close();
      return;
    }
    if ("operation" in request) {
      if (runtime || drive || stopped || Atomics.load(state, 0) === closed) request.reply.close();
      else if (request.operation === "read-configuration") void readConfiguration(request);
      else if (request.operation === "rename-configuration" && inspection) renameConfiguration(request);
      else request.reply.close();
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
      // Expiry seals admission and receipt. One admitted read may finish late;
      // the host discards that reply and the helper otherwise waits on stdin.
      if (pipe.write(request.frame)) {
        while (pending) {
          const bytes = pipe.read();
          if (!bytes.length) break;
          receive(bytes);
        }
        if (!pending) return;
      }
      // EOF before a complete runtime reply leaves the CLI to observe the request.
      if (runtime || drive) {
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
