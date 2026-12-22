import { createHmac, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { toUSVString } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { startHelperProcess } from "./helper-process.js";
import { WindowsHelperReplyOverflowError } from "../shared/windows-path-kind-errors.js";

type Child = ReturnType<typeof startHelperProcess>;
type Reply = { status: number; stdout: Buffer; stderr: Buffer; error?: Error };
type Step = { kind: "input"; size: number } | { kind: "out" | "err"; data: Buffer } | { kind: "poll" } | { kind: "wait" };

function request(key: Buffer, id: number, seq: number, bytes: Buffer) {
  const method = seq ? "helper/continue" : "helper/run";
  const params = { seq, data: bytes.toString("hex") };
  const header = { jsonrpc: "2.0", id, method };
  const auth = createHmac("sha256", key).update(JSON.stringify({ ...header, params })).digest("hex");
  return Buffer.from(`${JSON.stringify({ ...header, params: { ...params, auth } })}\n`);
}

function decode(key: Buffer, id: number, seq: number, line: Buffer) {
  const { kind, data } = JSON.parse(line.toString()).result;
  const result = { seq, kind, data };
  const header = { jsonrpc: "2.0", id };
  const auth = createHmac("sha256", key).update(JSON.stringify({ ...header, result })).digest("hex");
  const expected = Buffer.from(`${JSON.stringify({ ...header, result: { ...result, auth } })}\n`);
  if (line.length !== expected.length || !timingSafeEqual(line, expected) || typeof data !== "string" ||
    data.length % 2 || /[^0-9a-f]/u.test(data)) throw new Error("Invalid helper receipt");
  return { kind, bytes: Buffer.from(data, "hex") };
}

function* exchange(child: Child, key: Buffer, id: number, body: Buffer): Generator<Step, number, Buffer | undefined> {
  let seq = 0;
  let frame = request(key, id, seq, body);
  while (true) {
    while (frame.length) {
      const written = child.push(frame);
      if (!written) yield { kind: "wait" };
      frame = frame.subarray(written);
    }
    const line = child.poll();
    if (!line) {
      yield { kind: "wait" };
      continue;
    }
    const { kind, bytes } = decode(key, id, ++seq, line);
    if (kind === "exit" && bytes.length === 1) return bytes[0];
    if (kind === "out" || kind === "err") {
      yield { kind, data: bytes };
    } else if ((kind === "input" || kind === "poll") && bytes.length === 1) {
      const answer = yield kind === "input" ? { kind, size: bytes[0] } : { kind };
      frame = request(key, id, seq, answer ?? Buffer.alloc(0));
    } else throw new Error("Unexpected helper response");
  }
}

function operands(args: readonly string[], input?: Buffer) {
  if (args.some(arg => arg.includes("\0"))) throw new Error("Invalid helper operand");
  if (args.some(arg => toUSVString(arg) !== arg)) return;
  const bytes = Buffer.from(args.join("\0"), "utf16le");
  if (bytes.length > 65534 || (input?.length ?? 0) > 1024 * 1024 + 4) return;
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes, input ?? Buffer.alloc(0)]);
}

export function helperRequests(child: Child, key: Buffer) {
  let id = 1;
  let busy = false;
  let stopped = false;
  const abort = () => {
    if (stopped) return;
    stopped = true;
    child.abort();
  };
  void child.closed.then(() => { stopped = true; });
  const begin = (args: readonly string[], input?: Buffer) => {
    if (busy || stopped) return;
    const body = operands(args, input);
    if (!body) return;
    busy = true;
    return exchange(child, key, ++id, body);
  };

  // Use the existing host's synchronous contract only at synchronous call sites.
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  function sync(args: readonly string[], timeout: number, maxBuffer: number, input?: Buffer): Reply | undefined {
    const work = begin(args, input);
    if (!work) return;
    const start = performance.now();
    const deadline = start + timeout;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let received = 0;
    try {
      for (;;) {
        if (performance.now() >= deadline) throw Object.assign(new Error("Helper deadline exceeded"), { code: "ETIMEDOUT" });
        const next = work.next(undefined);
        if (next.done) return { status: next.value, stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
        const step = next.value;
        if (step.kind === "wait") {
          // A sub-millisecond wait can round up to a full scheduler tick. Poll briefly for fast local facts.
          if (performance.now() - start > 0.5) Atomics.wait(sleep, 0, 0, 0.1);
        } else if (step.kind === "out" || step.kind === "err") {
          received += step.data.length;
          if (received > maxBuffer) {
            if (step.kind === "out" && !err.length) throw new WindowsHelperReplyOverflowError("Helper output too large");
            throw Object.assign(new Error("Helper output too large"), { code: "ENOBUFS" });
          }
          (step.kind === "out" ? out : err).push(step.data);
        } else throw new Error("Unexpected interactive helper request");
      }
    } catch (error) {
      abort();
      throw error;
    } finally {
      busy = false;
    }
  }

  function stream(args: readonly string[], input?: Buffer) {
    const work = begin(args, input);
    if (!work) return;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const events = new EventEmitter();
    const operation = Object.assign(events, {
      stdin, stdout, stderr, pid: child.pid, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
      kill() { if (operation.exitCode === null && operation.signalCode === null) abort(); },
    });
    const run = async () => {
      let answer: Buffer | undefined;
      try {
        for (;;) {
          if (stopped) throw new Error("Helper session stopped");
          const next = work.next(answer);
          answer = undefined;
          if (next.done) {
            operation.exitCode = next.value;
            break;
          }
          const step = next.value;
          if (step.kind === "wait") await delay(1);
          else if (step.kind === "input") {
            while (!stopped && !stdin.writableEnded && stdin.readableLength < step.size) await delay(1);
            if (stopped) throw new Error("Helper input cancelled");
            answer = stdin.read(step.size) ?? undefined;
          } else if (step.kind === "poll") answer = Buffer.from([stdin.writableEnded ? 0 : 1]);
          else (step.kind === "out" ? stdout : stderr).write(step.data);
        }
      } catch {
        abort();
        await child.closed;
        operation.signalCode = "SIGKILL";
      } finally {
        busy = false;
        stdout.end();
        stderr.end();
        events.emit("exit", operation.exitCode, operation.signalCode);
        events.emit("close", operation.exitCode, operation.signalCode);
      }
    };
    queueMicrotask(() => { void run(); });
    return operation;
  }

  function exec(args: readonly string[], timeout: number, maxBuffer: number, input?: Buffer, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const op = stream(args, input);
    if (!op) return;
    return new Promise<Reply>((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let received = 0;
      const fail = (error: unknown) => { op.kill(); reject(error); };
      const cancel = () => fail(signal?.reason);
      const timer = setTimeout(() => fail(Object.assign(new Error("Helper deadline exceeded"), { code: "ETIMEDOUT" })), timeout);
      signal?.addEventListener("abort", cancel, { once: true });
      for (const [pipe, target] of [[op.stdout, out], [op.stderr, err]] as const) {
        pipe.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBuffer) fail(Object.assign(new Error("Helper output too large"), { code: "ENOBUFS" }));
          else target.push(chunk);
        });
      }
      op.once("close", (status: number | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (status === null) reject(new Error("Helper exchange failed"));
        else resolve({ status, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      });
    });
  }
  // Only independent observations may replay. Reserve half the original budget for verified recovery.
  function read(timeout: number, signal?: AbortSignal) {
    const deadline = performance.now() + timeout;
    const attemptMs = Math.floor(timeout / 2);
    const remaining = () => {
      signal?.throwIfAborted();
      const ms = Math.floor(deadline - performance.now());
      if (ms <= 0) throw Object.assign(new Error("Helper deadline exceeded"), { code: "ETIMEDOUT" });
      return ms;
    };
    const failed = (error: unknown) => {
      signal?.throwIfAborted();
      // Operand validation, output limits and native exit statuses are final.
      if (!stopped || (error as NodeJS.ErrnoException)?.code === "ENOBUFS") throw error;
      return undefined;
    };
    return {
      remaining, attemptMs,
      sync(args: readonly string[], maxBuffer: number, input?: Buffer) {
        try {
          return attemptMs > 0 ? sync(args, attemptMs, maxBuffer, input) : undefined;
        } catch (error) {
          return failed(error);
        }
      },
      exec(args: readonly string[], maxBuffer: number, input?: Buffer) {
        return attemptMs > 0 ? exec(args, attemptMs, maxBuffer, input, signal)?.catch(failed) : undefined;
      },
    };
  }
  return {
    sync, stream, exec, read,
    get available() { return !busy && !stopped; },
    get count() { return id - 1; },
    seal() {
      if (busy) abort();
      stopped = true;
      return busy ? undefined : ++id;
    },
  };
}
