import { isAscii } from "node:buffer";
import { lstatSync, type BigIntStats } from "node:fs";
import { type GenericMessage, isUserTurnMessage } from "../engine/llm/types.js";
import { SHA256_HEX } from "../lib/hex-digest-equal.js";
import { openReadOnlyFile } from "../shared/ave-home-authority.js";
import { isRecord } from "../shared/is-record.js";
import type { ScheduleRunRecord } from "../shared/routines-types.js";
import { checkVersion } from "./session-jsonl.js";
import { isScheduleRunRecord, storedSchedule } from "./session-scan.js";
import { transcriptDigest } from "./transcript-digest.js";

const MIB = 1024 * 1024;
const MAX_ROW = 32 * MIB;

export function regularTranscript(path: string) {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n || !Number.isSafeInteger(Number(file.size))) {
    throw new Error("Invalid large session source");
  }
  return file;
}

// A renderer page can omit fields and start in a tool batch. Never build a
// model request from it. Read the original bytes and pin identity on every pass.
// Visit synchronously inside a batch to avoid allocating iterator results for
// every row. Returning false stops before any later (possibly malformed) bytes.
export async function scanTranscriptRows(
  path: string, version: BigIntStats,
  visit: (row: unknown, start: number, length: number) => boolean,
  signal?: AbortSignal, proof?: { digest?: string }, searchOffset?: number,
) {
  const fromOffset = searchOffset ?? 0;
  if (!Number.isSafeInteger(fromOffset) || fromOffset < 0 || fromOffset > Number(version.size) || (proof && fromOffset !== 0)) {
    throw new RangeError("Invalid transcript scan offset");
  }
  const fd = await openReadOnlyFile(path);
  let hash: ReturnType<typeof transcriptDigest> | undefined;
  try {
    checkVersion(version, await fd.stat({ bigint: true }));
    signal?.throwIfAborted();
    if (proof) hash = transcriptDigest(Number(version.size), signal);
    const allocate = () => hash ? Buffer.from(new SharedArrayBuffer(MIB)) : Buffer.allocUnsafe(MIB);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const pending: Buffer[] = [];
    let split: Buffer | undefined;
    let start = fromOffset;
    let position = fromOffset;
    function rows(chunk: Buffer, bytesRead: number) {
      const bytes = chunk.subarray(0, bytesRead);
      const ascii = isAscii(bytes);
      let from = 0;
      while (from < bytesRead || (!bytesRead && pending.length)) {
        const lf = bytes.indexOf(10, from);
        const end = lf < 0 ? bytesRead : lf;
        const length = position + end - start;
        if (length > MAX_ROW) throw new RangeError("Session row exceeds scan memory budget");
        if (lf < 0 && bytesRead) {
          // Reuse enough space for both sides of one split. Keep unusually
          // long rows in chunks rather than retaining a maximum-size scratch.
          // A short probe or small fragment should not reserve this space.
          if (!pending.length && (split || length >= MIB / 8)) {
            split ??= Buffer.allocUnsafe(2 * MIB);
            bytes.copy(split, 0, from, end);
            pending.push(split.subarray(0, length));
          } else {
            pending.push(Buffer.from(bytes.subarray(from, end)));
          }
          break;
        }
        // An all-ASCII batch needs no per-row byte view or UTF-8 validation.
        // A partial row can still start in a different, non-ASCII batch.
        let line: string;
        if (ascii && !pending.length) {
          line = bytes.toString("latin1", from, end);
        } else {
          const part = bytes.subarray(from, end);
          let buffer = part;
          if (split && pending.length === 1) {
            part.copy(split, pending[0].length);
            buffer = split.subarray(0, length);
          } else if (pending.length) {
            buffer = Buffer.concat([...pending, part]);
          }
          line = isAscii(buffer) ? buffer.toString("latin1") : decoder.decode(buffer);
          pending.length = 0;
        }
        if (line.trim() && !visit(JSON.parse(line), start, length)) return false;
        from = end + 1;
        start = position + from;
      }
      return true;
    }
    // Overlap one read with decoding the preceding batch. A search can stop
    // early, so observe failures immediately and throw only on consumption.
    const read = (chunk: Buffer, offset: number) =>
      fd.read(chunk, 0, chunk.length, offset).catch((error: unknown) => ({ error }));
    signal?.throwIfAborted();
    // An early search hit (including a saved cursor) needs no MiB-scale read-ahead.
    // Full validation keeps the original two alternating buffers from the first read.
    const probe = searchOffset === undefined || proof ? undefined : Buffer.allocUnsafe(16 * 1024);
    let spare: Buffer | undefined;
    let pendingRead = read(probe ?? allocate(), position);
    while (true) {
      const chunk = await pendingRead;
      signal?.throwIfAborted();
      if ("error" in chunk) throw chunk.error;
      const { buffer, bytesRead } = chunk;
      if (bytesRead && buffer !== probe) {
        pendingRead = read(spare ?? allocate(), position + bytesRead);
        spare = buffer;
      }
      const ack = hash?.update(position, buffer.subarray(0, bytesRead));
      if (!rows(buffer, bytesRead)) return;
      if (proof && ack) {
        const result = await ack;
        signal?.throwIfAborted();
        if (result instanceof Error) throw result;
        if (!bytesRead && typeof result === "string" && SHA256_HEX.test(result)) proof.digest = result;
        else if (!bytesRead || result !== position + bytesRead) throw new Error("Invalid transcript digest response");
      }
      if (!bytesRead) break;
      position += bytesRead;
      if (buffer === probe) pendingRead = read(allocate(), position);
    }
    checkVersion(version, await fd.stat({ bigint: true }));
    checkVersion(version, regularTranscript(path));
  } finally {
    await Promise.all([fd.close(), hash?.close()]);
  }
}

/** Preserve usage accounting without retaining the transcript or tool outputs. */
export async function readLargeUsage(path: string, file: BigIntStats, version?: string) {
  const messages: unknown[] = [];
  await scanTranscriptRows(path, file, row => {
    if (!isRecord(row) || row.role !== "assistant" || !isRecord(row.meta)) return true;
    const { messageId, createdAt, turnSummary } = row.meta;
    if (isRecord(turnSummary)) messages.push({ role: "assistant", meta: { messageId, createdAt, turnSummary } });
    return true;
  });
  return { messages, version };
}

export async function inspectLargeTranscript(
  path: string, version: BigIntStats, signal: AbortSignal,
  preview?: (row: unknown, start: number, length: number) => boolean,
) {
  // Recovery can authenticate the original even though adding/removing a name changes ctime.
  const proof: { digest?: string } = {};
  let tail: Array<{ row: unknown; start: number }> | undefined;
  let tailBytes = 0;
  let scheduleBytes = 0;
  let count = 0;
  // Message ordinals exclude schedule records. Keep a bounded suffix for the
  // five completed user turns and any pending prompt, like the archive cursor.
  const recentTurnStarts: number[] = [];
  const schedules: ScheduleRunRecord[] = [];
  await scanTranscriptRows(path, version, (row, start, length) => {
    if (isScheduleRunRecord(row)) {
      const valid = storedSchedule(row);
      scheduleBytes += length;
      if (!valid || scheduleBytes > 8 * MIB) throw new Error("Invalid or oversized session schedule history");
      schedules.push(valid);
      return true;
    }
    if (!isRecord(row) || !["assistant", "user", "tool_result"].includes(String(row.role))
      || !(typeof row.content === "string" || (row.role === "user" && Array.isArray(row.content)))) {
      throw new Error("Invalid large session message");
    }
    if (!tail && isUserTurnMessage(row as GenericMessage)) {
      recentTurnStarts.push(count);
      if (recentTurnStarts.length > 8) recentTurnStarts.shift();
    }
    count++;
    if (isRecord(row.meta) && row.meta.compactBoundary === true) {
      if (row.role !== "user") throw new Error("Invalid session summary boundary");
      tail = [];
      tailBytes = 0;
    }
    // A draft is disposable. Never use it to authorize a send or shorten validation.
    if (preview && (tail || schedules.length || !preview(row, start, length))) preview = undefined;
    if (tail) {
      tailBytes += length;
      if (tailBytes <= MAX_ROW) tail.push({ row, start });
    }
    return true;
  }, signal, proof);
  if (!proof.digest) throw new Error("Incomplete transcript digest");
  if (!count || tailBytes > MAX_ROW) throw new RangeError("Session has no bounded resume context");
  // Replay synchronously within each lazy batch. A visitor error stops before the next row is decoded.
  async function source(visit: (item: { row: unknown; start: number }) => void) {
    await scanTranscriptRows(path, version, (row, start) => {
      if (isScheduleRunRecord(row)) return true;
      visit({ row, start });
      signal.throwIfAborted();
      return true;
    }, signal);
  }
  return { tail, source, count, schedules, recentTurnStarts, digest: proof.digest };
}
