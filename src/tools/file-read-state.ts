// Permit session edits only when current bytes match the last read or tool write; timestamps explain refusals, never authorize.
// Records are bounded and memory-only, so eviction or restart safely requires another read.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { handleChunks, readTextFileWindow } from "./file-read-core.js";

export interface FileReadRecord {
  readonly mtimeMs: number;
  readonly size: number;
  // Workload reads expose only a window, so the host cannot verify unchanged bytes.
  readonly sha256: string | null;
}

const MAX_TRACKED_SESSIONS = 64;
const MAX_TRACKED_PATHS_PER_SESSION = 2_000;

const sessions = new Map<string, Map<string, FileReadRecord>>();

function touchSession(sessionId: string): Map<string, FileReadRecord> {
  let records = sessions.get(sessionId);
  if (records) {
    sessions.delete(sessionId);
  } else {
    records = new Map();
  }
  sessions.set(sessionId, records);
  while (sessions.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  return records;
}

// Canonicalize aliases to one file identity; missing targets use the resolved parent.
export async function fileReadKey(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    try {
      return join(await realpath(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

/** Key for a path inside the disposable workload; never equal to a host key. */
export function workloadFileReadKey(guestPath: string): string {
  return `workload:${guestPath}`;
}

export function recordFileRead(sessionId: string, key: string, record: FileReadRecord): void {
  const records = touchSession(sessionId);
  records.delete(key);
  records.set(key, record);
  while (records.size > MAX_TRACKED_PATHS_PER_SESSION) {
    const oldest = records.keys().next().value;
    if (oldest === undefined) break;
    records.delete(oldest);
  }
}

export function lookupFileRead(sessionId: string, key: string): FileReadRecord | undefined {
  return sessions.get(sessionId)?.get(key);
}

export function forgetFileRead(sessionId: string, key: string): void {
  sessions.get(sessionId)?.delete(key);
}

export function disposeSessionFileReads(sessionId: string): void {
  sessions.delete(sessionId);
  shownReads.delete(sessionId);
  readPointers.delete(sessionId);
}

/** The read_file result that last carried a file's text into the conversation: which bytes, which window, and a digest of
 * exactly what it showed. It only names that result; whether the model still has it is checked against the history. */
export interface ShownReadRecord {
  readonly sha256: string;
  readonly offset: number;
  readonly limit: number | undefined;
  readonly toolUseId: string;
  readonly outputSha256: string;
  readonly outputLength: number;
}

/** The read_file result that stands in for a re-read of unchanged text: it names the earlier result that shows it. */
export function unchangedReadPointer(path: string, toolUseId: string, firstLine: number, lastLine: number, totalLines: number): string {
  return `${path} is unchanged since the read_file result ${toolUseId} earlier in this conversation, which still shows lines ` +
    `${firstLine}-${lastLine} of ${totalLines} exactly as they are now. Use that result instead of reading the file again.`;
}

// read_file results that returned an unchangedReadPointer, by session: pointer toolUseId -> the toolUseId it names. The
// loop takes the entry when it appends the result and keeps it on the row (MessageMeta.readPointerTo); the text is never
// parsed back.
const readPointers = new Map<string, Map<string, string>>();

export function recordReadPointer(sessionId: string, pointerToolUseId: string, targetToolUseId: string): void {
  let pointers = readPointers.get(sessionId);
  if (!pointers) {
    pointers = new Map();
    readPointers.set(sessionId, pointers);
  }
  pointers.set(pointerToolUseId, targetToolUseId);
}

/** The toolUseId the read_file result `pointerToolUseId` pointed at, once: the entry is removed. */
export function takeReadPointer(sessionId: string, pointerToolUseId: string): string | undefined {
  const pointers = readPointers.get(sessionId);
  const target = pointers?.get(pointerToolUseId);
  if (target !== undefined) pointers?.delete(pointerToolUseId);
  return target;
}

const shownReads = new Map<string, Map<string, ShownReadRecord>>();

export function recordShownRead(sessionId: string, key: string, record: ShownReadRecord): void {
  let records = shownReads.get(sessionId);
  if (records) shownReads.delete(sessionId);
  else records = new Map();
  shownReads.set(sessionId, records);
  while (shownReads.size > MAX_TRACKED_SESSIONS) {
    const oldest = shownReads.keys().next().value;
    if (oldest === undefined) break;
    shownReads.delete(oldest);
  }
  records.delete(key);
  records.set(key, record);
  while (records.size > MAX_TRACKED_PATHS_PER_SESSION) {
    const oldest = records.keys().next().value;
    if (oldest === undefined) break;
    records.delete(oldest);
  }
}

export function lookupShownRead(sessionId: string, key: string): ShownReadRecord | undefined {
  return shownReads.get(sessionId)?.get(key);
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Count CR, LF, and CRLF consistently with the line-window reader, including across chunk boundaries.
function createFileDigest() {
  const hash = createHash("sha256");
  let separators = 0;
  let size = 0;
  let previous = -1;
  const add = (bytes: Buffer): void => {
    hash.update(bytes);
    size += bytes.length;
    if (bytes.length === 0) return;
    for (let at = bytes.indexOf(0x0d); at !== -1; at = bytes.indexOf(0x0d, at + 1)) {
      separators += 1;
    }
    for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) {
      // The LF of a CRLF pair was already counted with its CR.
      const before = at > 0 ? bytes[at - 1] : previous;
      if (before !== 0x0d) separators += 1;
    }
    previous = bytes[bytes.length - 1]!;
  };
  const finish = () => {
    const endsWithSeparator = previous === 0x0a || previous === 0x0d;
    const lineCount = size === 0 ? 0 : separators + (endsWithSeparator ? 0 : 1);
    return { sha256: hash.digest("hex"), lineCount, size };
  };
  return { add, finish, get size() { return size; } };
}

export async function hashAndCountLines(source: string | FileHandle): Promise<{ sha256: string; lineCount: number; size: number }> {
  const digest = createFileDigest();
  const input: AsyncIterable<Buffer> = typeof source === "string" ? createReadStream(source) : handleChunks(source);
  for await (const chunk of input) digest.add(chunk);
  return digest.finish();
}

export async function readAndHashFileWindow(handle: FileHandle, offset: number, limit: number, verifyWindow: () => void) {
  const digest = createFileDigest();
  const window = await readTextFileWindow(handle, offset, limit, digest.add);
  verifyWindow();
  // Resume after the last byte read, not after the last decoded line. Keep using the same sealed handle.
  if (window.truncated) {
    for await (const chunk of handleChunks(handle, undefined, digest.size)) digest.add(chunk);
  }
  return { window, whole: digest.finish() };
}
