import { hash } from "node:crypto";
import { closeSync, fstatSync, statSync, type BigIntStats } from "node:fs";
import { type GenericMessage, isTurnStartMessage } from "../engine/llm/types.js";
import { openNonblockingReadOnlyFileSync } from "../shared/ave-home-authority.js";
import { regularTranscript } from "./large-session-resume.js";
import { checkVersion, readExactly } from "./session-jsonl.js";
import { isScheduleRunRecord } from "./session-scan.js";

export const LARGE_SESSION_BYTES = 128 * 1024 * 1024;
const PAGE_BYTES = 256 * 1024;
// Include the preceding LF so a turn aligned to a read boundary is complete
// without fetching another chunk solely to discover its start.
const INITIAL_READ_BYTES = PAGE_BYTES / 2 + 1;
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
// Keep one empty buffer between synchronous scroll reads. A nested read
// during row stamping must never overwrite the outer scan's bytes.
let spareChunk: Buffer | undefined;

export function isLargeSessionFile(path: string): boolean {
  return (statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= LARGE_SESSION_BYTES;
}

type Stamp = (sessionId: string, offset: number, message: unknown) => unknown;

/** Preserve the cursor space when the original bytes move to an immutable checkpoint. */
export interface ArchivedHistory {
  source: string;
  copy: string;
  end: number;
}

export function historyRevision(sessionId: string, file: BigIntStats) {
  return hash("sha256", [sessionId, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"));
}

export function historyCursor(source: string, offset: number) {
  return `${offset}.${hash("sha256", `${source}:${offset}`)}`;
}

/**
 * A display window is independent of the model's compaction boundary. Read back
 * to a user turn, never returning a tool result without the start of its turn.
 * A stale cursor must not fall through to the whole-file loader.
 */
export function readSessionHistoryPage(
  path: string, sessionId: string, before: string | undefined, stamp: Stamp, archive?: ArchivedHistory,
) {
  if (before === undefined && !isLargeSessionFile(path)) return undefined;
  const version = regularTranscript(path);
  const fd = openNonblockingReadOnlyFileSync(path);
  let initial: Buffer | undefined;
  try {
    checkVersion(version, fstatSync(fd, { bigint: true }));
    const size = Number(version.size);
    const revision = historyRevision(sessionId, version);
    if (archive ? archive.copy !== revision || !Number.isSafeInteger(archive.end) || archive.end <= 0 || archive.end >= size
      : size < LARGE_SESSION_BYTES) throw new Error("Invalid history page source");
    const cursor = (offset: number) => historyCursor(archive?.source ?? revision, offset);
    const end = before === undefined ? size : Number(before.split(".", 1)[0]);
    // A cursor issued before archival remains valid only in the portion that
    // wasn't carried into the new transcript. Never repeat its retained tail.
    if ((archive && end > archive.end)
      || (before !== undefined && (!Number.isSafeInteger(end) || end <= 0 || end >= size || before !== cursor(end)))) {
      throw new Error("Stale history page");
    }

    const messages: unknown[] = [];
    if (end >= INITIAL_READ_BYTES) {
      initial = spareChunk ?? Buffer.allocUnsafe(INITIAL_READ_BYTES);
      spareChunk = undefined;
    }
    let chunk = initial ?? Buffer.allocUnsafe(end);
    let start = end;
    let turns = 0;
    // Track only offsets across chunks. Re-read a split line once rather than
    // concatenating a growing string or splitting a multibyte character.
    scan: for (let right = end; right > 0;) {
      // Small turns normally hit the turn limit in the first read. Switch
      // to larger reads for long turns, keeping one extra LF at the hard cap.
      const scanned = end - right;
      if (scanned >= PAGE_BYTES && chunk.length < PAGE_BYTES) chunk = Buffer.allocUnsafe(Math.min(PAGE_BYTES, right));
      const left = Math.max(0, right - Math.min(chunk.length, MAX_PAGE_BYTES + 1 - scanned));
      const data = chunk.subarray(0, right - left);
      readExactly(fd, data, data.length, left);
      if (right === end && before !== undefined && data.at(-1) !== 10) {
        // Archive boundaries may exclude the final delimiter.
        const delimiter = Buffer.allocUnsafe(1);
        if (end !== archive?.end) throw new Error("Stale history page");
        readExactly(fd, delimiter, 1, end);
        if (delimiter[0] !== 10) throw new Error("Stale history page");
      }
      for (let i = data.length; i >= 0;) {
        // Negative search offsets wrap from the end. Only the first chunk has an implicit line start.
        i = i === 0 ? -1 : data.lastIndexOf(10, i - 1);
        if (i < 0 && left !== 0) break;
        const offset = left + i + 1;
        const length = start - offset;
        if (end - offset > MAX_PAGE_BYTES) throw new RangeError("History turn exceeds the display limit");
        start = offset;
        if (!length) continue;
        let line: string;
        // If only the LF lies in the next chunk, its first byte already
        // established the boundary. Decode without copying the whole row.
        if (offset + length <= right + 1) {
          line = data.toString("utf8", i + 1, Math.min(data.length, i + 1 + length));
        } else {
          const bytes = Buffer.allocUnsafe(length);
          const copied = data.copy(bytes, 0, i + 1);
          readExactly(fd, bytes.subarray(copied), length - copied, right);
          line = bytes.toString("utf8");
        }
        line = line.trim();
        if (!line) continue;
        let row: unknown;
        try { row = JSON.parse(line); } catch (error) {
          if (error instanceof SyntaxError) continue;
          throw error;
        }
        if (!row || typeof row !== "object" || !("role" in row) || !("content" in row) || isScheduleRunRecord(row)) continue;
        messages.push(stamp(sessionId, offset, row));
        if (isTurnStartMessage(row as GenericMessage) && (++turns >= 32 || end - offset >= PAGE_BYTES)) break scan;
      }
      right = left;
      if (end - right > MAX_PAGE_BYTES && right > 0) throw new RangeError("History turn exceeds the display limit");
    }
    checkVersion(version, fstatSync(fd, { bigint: true }));
    checkVersion(version, regularTranscript(path));
    return { messages: messages.reverse(), start, end, bytes: end - start, ...(start ? { before: cursor(start) } : {}) };
  } finally {
    if (initial) {
      initial.fill(0);
      spareChunk = initial;
    }
    closeSync(fd);
  }
}
