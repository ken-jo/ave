import { hash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type BigIntStats } from "node:fs";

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
  onBlock?(offset: number, digest: Buffer): void;
  onSkipped?(span: PhysicalSpan, malformed: boolean): void;
  firstLine?: number;
  source?: PhysicalSpan["source"];
}

interface JsonlVisitor extends ScanHooks {
  onRecord(value: unknown, bytes: number, span: PhysicalSpan): void;
  onMalformedLine(): void;
}

function checkVersion(before: BigIntStats, after: BigIntStats) {
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
    || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("Session source changed during scan");
  }
}

/** Only resume at a verified LF. An unterminated row is provisional even when it already parses. */
export function scanJsonlFile(path: string, visitor: JsonlVisitor, cursor = 0) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    const bytes = Number(before.size);
    if (!before.isFile() || !Number.isSafeInteger(bytes)) throw new Error("Invalid session source");
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > bytes
      || (cursor > 0 && (readSync(fd, chunk, 0, 1, cursor - 1) !== 1 || chunk[0] !== 10))) {
      throw new RangeError("Invalid session byte cursor");
    }

    let ordinal = visitor.firstLine ?? 0;
    let lastCompleteOffset = cursor;
    let carryBytes = 0;
    const parts: Buffer[] = [];
    function finish(start: number, end: number, lf: boolean) {
      const length = carryBytes + end - start;
      if (length > MAX_ROW_BYTES) throw new RangeError("Session row exceeds scan memory budget");
      // Split bytes before decoding so a short read cannot split a code point.
      let line: string;
      if (carryBytes === 0) {
        line = chunk.toString("utf8", start, end);
      } else {
        parts.push(chunk.subarray(start, end));
        line = Buffer.concat(parts, length).toString("utf8");
        parts.length = carryBytes = 0;
      }
      const cr = line.endsWith("\r");
      const span = { source: visitor.source ?? "transcript", line: ordinal++, start: lastCompleteOffset,
        end: lastCompleteOffset + length, lf, cr };
      if (cr) line = line.slice(0, -1);
      if (!line.trim()) return visitor.onSkipped?.(span, false);
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        visitor.onSkipped?.(span, true);
        visitor.onMalformedLine();
        return;
      }
      visitor.onRecord(row, length, span);
    }

    for (let offset = cursor; offset < bytes;) {
      const size = Math.min(CHUNK_BYTES - (offset % 65536), bytes - offset);
      visitor.onChunk?.(offset, offset + size);
      let filled = 0;
      while (filled < size) {
        const read = readSync(fd, chunk, filled, size - filled, offset + filled);
        if (!read) throw new Error("Session source changed during scan");
        filled += read;
      }
      if (visitor.onBlock) {
        for (let pos = 0; pos < size;) {
          const end = Math.min(size, pos + 65536 - ((offset + pos) % 65536));
          visitor.onBlock(offset + pos, hash("sha256", chunk.subarray(pos, end), "buffer"));
          pos = end;
        }
      }
      const data = size === CHUNK_BYTES ? chunk : chunk.subarray(0, size);
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        finish(start, end, true);
        start = end + 1;
        lastCompleteOffset = offset + start;
      }
      offset += size;
      if (start < size) {
        if (offset === bytes) finish(start, size, false);
        else {
          carryBytes += size - start;
          if (carryBytes > MAX_ROW_BYTES) throw new RangeError("Session row exceeds scan memory budget");
          parts.push(Buffer.from(data.subarray(start)));
        }
      }
    }
    checkVersion(before, fstatSync(fd, { bigint: true }));
    checkVersion(before, statSync(path, { bigint: true }));
    return { bytes, lastCompleteOffset };
  } finally {
    closeSync(fd);
  }
}
