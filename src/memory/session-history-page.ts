import { hash } from "node:crypto";
import { closeSync, fstatSync, statSync, type BigIntStats } from "node:fs";
import { type GenericMessage, isTurnStartMessage } from "../engine/llm/types.js";
import { openNonblockingReadOnlyFileSync } from "../shared/ave-home-authority.js";
import { regularTranscript } from "./large-session-resume.js";
import { checkVersion, readExactly } from "./session-jsonl.js";
import { isScheduleRunRecord } from "./session-scan.js";

export const LARGE_SESSION_BYTES = 128 * 1024 * 1024;
const PAGE_BYTES = 256 * 1024;
const MAX_PAGE_BYTES = 32 * 1024 * 1024;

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
  try {
    checkVersion(version, fstatSync(fd, { bigint: true }));
    const size = Number(version.size);
    const revision = historyRevision(sessionId, version);
    if (archive ? archive.copy !== revision : size < LARGE_SESSION_BYTES) throw new Error("Invalid history page source");
    const cursor = (offset: number) => historyCursor(archive?.source ?? revision, offset);
    const end = before === undefined ? size : Number(before.split(".", 1)[0]);
    if (before !== undefined && (!Number.isSafeInteger(end) || end <= 0 || end >= size || before !== cursor(end))) {
      throw new Error("Stale history page");
    }

    const messages: unknown[] = [];
    const chunk = Buffer.allocUnsafe(PAGE_BYTES);
    let start = end;
    let turns = 0;
    // Track only offsets across chunks. Re-read a split line once rather than
    // concatenating a growing string or splitting a multibyte character.
    scan: for (let right = end; right > 0;) {
      const left = Math.max(0, right - PAGE_BYTES);
      const data = chunk.subarray(0, right - left);
      readExactly(fd, data, data.length, left);
      for (let i = data.length; i >= 0;) {
        // Negative search offsets wrap from the end. Only the first chunk has an implicit line start.
        i = i === 0 ? -1 : data.lastIndexOf(10, i - 1);
        if (i < 0 && left !== 0) break;
        const offset = left + i + 1;
        const length = start - offset;
        if (end - offset > MAX_PAGE_BYTES) throw new RangeError("History turn exceeds the display limit");
        start = offset;
        if (!length) continue;
        const bytes = offset + length <= right ? data.subarray(i + 1, i + 1 + length) : Buffer.allocUnsafe(length);
        if (offset + length > right) readExactly(fd, bytes, length, offset);
        const line = bytes.toString("utf8").trim();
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
      if (end - right >= MAX_PAGE_BYTES && right > 0) throw new RangeError("History turn exceeds the display limit");
    }
    checkVersion(version, fstatSync(fd, { bigint: true }));
    checkVersion(version, regularTranscript(path));
    return { messages: messages.reverse(), start, ...(start ? { before: cursor(start) } : {}) };
  } finally {
    closeSync(fd);
  }
}
