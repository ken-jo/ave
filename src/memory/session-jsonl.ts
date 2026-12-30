import { hash } from "node:crypto";
import { closeSync, fstatSync, readSync, statSync, type BigIntStats } from "node:fs";
import { openNonblockingReadOnlyFileSync, openReadOnlyFile } from "../shared/ave-home-authority.js";

const CHUNK_BYTES = 1024 * 1024;
// A single decoded record must fit in memory. A resource limit is never a malformed line.
const MAX_ROW_BYTES = 32 * CHUNK_BYTES;

export interface PhysicalSpan {
  source: "transcript" | "checkpoint";
  line: number;
  start: number;
  end: number;
  lf: boolean;
  cr: boolean;
}

export interface ScanHooks {
  onChunk?(offset: number, end: number): void;
  /** Borrowed input. The row occupies span.end - span.start bytes at start. Do not retain or modify it. */
  onRecordBytes?(row: unknown, span: PhysicalSpan, chunk: Buffer, start: number): void;
  onBlock?(offset: number, digest: Buffer): void;
  onSkipped?(span: PhysicalSpan, malformed: boolean): void;
  firstLine?: number;
  source?: PhysicalSpan["source"];
}

interface JsonlVisitor extends ScanHooks {
  onRecord(value: unknown, bytes: number, span: PhysicalSpan): void;
  onMalformedLine(): void;
}

export function checkVersion(before: BigIntStats, after: BigIntStats) {
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
    || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("Session source changed during scan");
  }
}

export function readExactly(fd: number, buffer: Buffer, size: number, offset: number) {
  for (let filled = 0; filled < size;) {
    const read = readSync(fd, buffer, filled, Math.min(CHUNK_BYTES, size - filled), offset + filled);
    if (!read) throw new Error("Session source changed during scan");
    filled += read;
  }
}

// The ordinary synchronous readers never request a pause. The index builder
// resumes the same scan (including its open descriptor) after storage drains.
export function finishScan<T>(steps: Generator<void, T>) {
  const result = steps.next();
  if (!result.done) throw new Error("Unexpected pause in synchronous scan");
  return result.value;
}

function* scanChunks(path: string, cursor: number, visitor: ScanHooks,
  visit: (data: Buffer, offset: number, last: boolean, fd: number) => void | Generator<void>) {
  const fd = openNonblockingReadOnlyFileSync(path);
  try {
    const before = fstatSync(fd, { bigint: true });
    const bytes = Number(before.size);
    if (!before.isFile() || !Number.isSafeInteger(bytes)) throw new Error("Invalid session source");
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, bytes)));
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > bytes
      || (cursor > 0 && (readSync(fd, chunk, 0, 1, cursor - 1) !== 1 || chunk[0] !== 10))) {
      throw new RangeError("Invalid session byte cursor");
    }

    for (let offset = cursor; offset < bytes;) {
      const size = Math.min(CHUNK_BYTES - (offset % 65536), bytes - offset);
      visitor.onChunk?.(offset, offset + size);
      readExactly(fd, chunk, size, offset);
      if (visitor.onBlock) {
        for (let pos = 0; pos < size;) {
          const end = Math.min(size, pos + 65536 - ((offset + pos) % 65536));
          visitor.onBlock(offset + pos, hash("sha256", chunk.subarray(pos, end), "buffer"));
          pos = end;
        }
      }
      const data = size === CHUNK_BYTES ? chunk : chunk.subarray(0, size);
      const steps = visit(data, offset, offset + size === bytes, fd);
      if (steps) yield* steps;
      offset += size;
    }
    checkVersion(before, fstatSync(fd, { bigint: true }));
    checkVersion(before, statSync(path, { bigint: true }));
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Decode sparse candidates only. Keep a marker-sized overlap and the start offset of the unfinished line.
 * A matching line spanning blocks can be read back from the same verified descriptor without buffering unrelated rows. */
export function scanMatchingJsonlLines(path: string, marker: string, visit: (line: string) => void): void {
  finishScan(scanChunks(path, 0, {}, matchingLines(marker, visit)));
}

/** Yield between blocks so opening a conversation does not wait for the schedule scan. */
export async function scanMatchingLinesForDisplay(path: string, marker: string, visit: (line: string) => void) {
  const accept = matchingLines(marker, visit);
  const file = await openReadOnlyFile(path);
  try {
    const version = await file.stat({ bigint: true });
    const size = Number(version.size);
    if (!version.isFile() || !Number.isSafeInteger(size)) throw new Error("Invalid session source");
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(size - offset, CHUNK_BYTES), offset);
      if (!bytesRead) throw new Error("Session source changed during scan");
      accept(buffer.subarray(0, bytesRead), offset, offset + bytesRead === size, file.fd);
      offset += bytesRead;
    }
    checkVersion(version, await file.stat({ bigint: true }));
    checkVersion(version, statSync(path, { bigint: true }));
  } finally {
    await file.close();
  }
}

function matchingLines(marker: string, visit: (line: string) => void) {
  const needle = Buffer.from(marker);
  if (!needle.length || needle.length > CHUNK_BYTES || needle.includes(10)) throw new RangeError("Invalid session line marker");
  const overlap = needle.length - 1;
  let suffix = Buffer.alloc(0);
  let rowStart = 0;
  let pending = false;
  return (data: Buffer, offset: number, last: boolean, fd: number) => {
    const split = suffix.length > 0 && Buffer.concat([suffix, data.subarray(0, overlap)]).includes(needle);
    let hit = pending || split ? 0 : data.indexOf(needle);
    while (hit !== -1) {
      const lf = hit === 0 ? -1 : data.lastIndexOf(10, hit - 1);
      const start = lf === -1 ? rowStart : offset + lf + 1;
      const end = data.indexOf(10, hit);
      pending = end === -1 && !last;
      if (pending) break;
      const stop = end === -1 ? data.length : end;
      const length = offset + stop - start;
      // Existing transcripts can contain a large unrelated message with this
      // literal. Preserve the sparse reader's single-line decoding semantics.
      if (start < offset) {
        const line = Buffer.allocUnsafe(length);
        readExactly(fd, line, length, start);
        visit(line.toString("utf8"));
      } else {
        visit(data.toString("utf8", start - offset, stop));
      }
      hit = data.indexOf(needle, stop + 1);
    }
    const newline = data.lastIndexOf(10);
    if (newline !== -1) rowStart = offset + newline + 1;
    suffix = Buffer.from(data.subarray(Math.max(0, data.length - overlap)));
  };
}

/** Only resume at a verified LF. An unterminated row is provisional even when it already parses. */
export function scanJsonlFile(path: string, visitor: JsonlVisitor, cursor = 0) {
  return finishScan(scanJsonlSteps(path, visitor, cursor));
}

export function* scanJsonlSteps(path: string, visitor: Omit<JsonlVisitor, "onRecord"> & {
  onRecord(value: unknown, bytes: number, span: PhysicalSpan): void | Generator<void>;
}, cursor = 0, pause?: () => boolean) {
  let ordinal = visitor.firstLine ?? 0;
  let lastCompleteOffset = cursor;
  let carryBytes = 0;
  const parts: Buffer[] = [];
  function finish(chunk: Buffer, start: number, end: number, lf: boolean) {
    const length = carryBytes + end - start;
    if (length > MAX_ROW_BYTES) throw new RangeError("Session row exceeds scan memory budget");
    // Split bytes before decoding so a short read cannot split a code point.
    if (carryBytes !== 0) {
      parts.push(chunk.subarray(start, end));
      chunk = Buffer.concat(parts, length);
      start = 0;
      parts.length = carryBytes = 0;
    }
    let line = chunk.toString("utf8", start, start + length);
    const cr = line.endsWith("\r");
    const span = { source: visitor.source ?? "transcript", line: ordinal++, start: lastCompleteOffset,
      end: lastCompleteOffset + length, lf, cr };
    if (cr) line = line.slice(0, -1);
    if (!line.trim()) {
      visitor.onSkipped?.(span, false);
      return;
    }
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      visitor.onSkipped?.(span, true);
      visitor.onMalformedLine();
      return;
    }
    visitor.onRecordBytes?.(row, span, chunk, start);
    const steps = visitor.onRecord(row, length, span);
    // Plain visitors have a void contract, including handlers returning an
    // incidental value (e.g. Array.push). Only resumable visitors return steps.
    return pause ? steps : undefined;
  }
  const bytes = yield* scanChunks(path, cursor, visitor, function* (data, offset, last) {
    if (pause?.()) yield;
    let start = 0;
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      const steps = finish(data, start, end, true);
      if (steps) yield* steps;
      if (pause?.()) yield;
      start = end + 1;
      lastCompleteOffset = offset + start;
    }
    if (start < data.length) {
      if (last) {
        const steps = finish(data, start, data.length, false);
        if (steps) yield* steps;
        if (pause?.()) yield;
      }
      else {
        carryBytes += data.length - start;
        if (carryBytes > MAX_ROW_BYTES) throw new RangeError("Session row exceeds scan memory budget");
        parts.push(Buffer.from(data.subarray(start)));
      }
    }
  });
  return { bytes, lastCompleteOffset };
}
