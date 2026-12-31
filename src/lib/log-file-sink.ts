/** Use an in-process async sink because packaged worker entry resolution fails. Create private POSIX files at open; Windows confidentiality relies on inherited home ACLs. */
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import fsPromises, { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { aveHome } from "../shared/ave-home.js";
import { LOG_RETENTION_DAYS } from "../shared/log-retention.js";
import { utcDateKey } from "../shared/local-date.js";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./atomic-file.js";
import { createAsyncLogDestination } from "./async-log-destination.js";

export { LOG_RETENTION_DAYS } from "../shared/log-retention.js";

export const LOG_MAX_BYTES = 10 * 1024 * 1024;

/** Prune oldest per-day sequences so size rolling cannot create unbounded daily files. */
export const LOG_MAX_FILES_PER_DAY = 20;

/** Independently cap total bytes across days, pruning oldest date and sequence first. */
export const LOG_MAX_TOTAL_BYTES = 200 * 1024 * 1024;

const ROLLOVER_RETRY_INTERVAL_MS = 1_000;

function baseFileName(dateStr: string): string {
  return `ave-${dateStr}.log`;
}

function seqFileName(dateStr: string, seq: number): string {
  return seq <= 0 ? baseFileName(dateStr) : `ave-${dateStr}.${seq}.log`;
}

export function parseLogFileDate(fileName: string): string | null {
  const m = fileName.match(/^ave-(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.log$/);
  return m ? m[1] : null;
}

/** Create private log directories synchronously during early boot; POSIX modes do not protect Windows files. */
function ensureLogDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  try {
    chmodSync(dir, PRIVATE_DIR_MODE);
  } catch {
    /* A pre-existing directory with unchangeable mode must not block boot. */
  }
}

/** Retention cleanup is best-effort; unreadable or locked entries must not fail boot. */
export function pruneOldLogs(dir: string, retentionDays: number, now: number = Date.now()): string[] {
  const deleted: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return deleted;
  }
  const cutoffMs = retentionDays * 86_400_000;
  for (const fname of entries) {
    const dateStr = parseLogFileDate(fname);
    if (!dateStr) continue;
    const fileMs = new Date(dateStr).getTime();
    if (isNaN(fileMs)) continue;
    if (now - fileMs >= cutoffMs) {
      try {
        unlinkSync(join(dir, fname));
        deleted.push(fname);
      } catch {
        /* Locked or removed files must not break retention. */
      }
    }
  }
  return deleted;
}

interface LogFileInfo {
  name: string;
  dateStr: string;
  seq: number;
  size: number;
}

export function byLogAge(a: Pick<LogFileInfo, "dateStr" | "seq">, b: Pick<LogFileInfo, "dateStr" | "seq">): number {
  return a.dateStr === b.dateStr ? a.seq - b.seq : a.dateStr < b.dateStr ? -1 : 1;
}

export function parseLogSeq(fileName: string): number {
  const m = fileName.match(/^ave-\d{4}-\d{2}-\d{2}\.(\d+)\.log$/);
  return m ? parseInt(m[1], 10) : 0;
}

function listLogFiles(dir: string): LogFileInfo[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LogFileInfo[] = [];
  for (const name of entries) {
    const dateStr = parseLogFileDate(name);
    if (!dateStr) continue;
    let size = 0;
    try {
      size = statSync(join(dir, name)).size;
    } catch {
      continue;
    }
    out.push({ name, dateStr, seq: parseLogSeq(name), size });
  }
  return out;
}

/** Prune oldest files under both caps, never the active file; cleanup failures must not stop logging. */
export function capLogTree(
  dir: string,
  opts: { maxFilesPerDay?: number; maxTotalBytes?: number; keepFile?: string } = {},
): string[] {
  const maxFilesPerDay = opts.maxFilesPerDay ?? LOG_MAX_FILES_PER_DAY;
  const maxTotalBytes = opts.maxTotalBytes ?? LOG_MAX_TOTAL_BYTES;
  const deleted: string[] = [];

  let files = listLogFiles(dir);

  const remove = (f: LogFileInfo): void => {
    if (opts.keepFile && join(dir, f.name) === opts.keepFile) return;
    try {
      unlinkSync(join(dir, f.name));
      deleted.push(f.name);
    } catch {
      /* Skip locked or removed files without throwing. */
    }
  };

  const byDay = new Map<string, LogFileInfo[]>();
  for (const f of files) {
    const list = byDay.get(f.dateStr) ?? [];
    list.push(f);
    byDay.set(f.dateStr, list);
  }
  for (const list of byDay.values()) {
    if (list.length <= maxFilesPerDay) continue;
    list.sort(byLogAge);
    const overflow = list.slice(0, list.length - maxFilesPerDay);
    for (const f of overflow) remove(f);
  }

  files = listLogFiles(dir).filter((f) => !deleted.includes(f.name));
  let total = files.reduce((s, f) => s + f.size, 0);
  if (total > maxTotalBytes) {
    files.sort(byLogAge);
    for (const f of files) {
      if (total <= maxTotalBytes) break;
      if (opts.keepFile && join(dir, f.name) === opts.keepFile) continue;
      const before = deleted.length;
      remove(f);
      if (deleted.length > before) total -= f.size;
    }
  }
  return deleted;
}

async function capLogTreeAfterRoll(dir: string, currentFile: () => string): Promise<void> {
  const files: LogFileInfo[] = [];
  const byDay = new Map<string, LogFileInfo[]>();
  for (const name of await readdir(dir)) {
    const dateStr = parseLogFileDate(name);
    if (!dateStr) continue;
    try {
      const file = { name, dateStr, seq: parseLogSeq(name), size: (await fsPromises.stat(join(dir, name))).size };
      const day = byDay.get(dateStr) ?? [];
      day.push(file);
      byDay.set(dateStr, day);
      files.push(file);
    } catch {
      // Another process may have removed the file.
    }
  }

  const removed = new Set<LogFileInfo>();
  for (const daily of byDay.values()) {
    if (daily.length <= LOG_MAX_FILES_PER_DAY) continue;
    daily.sort(byLogAge);
    for (const file of daily.slice(0, daily.length - LOG_MAX_FILES_PER_DAY)) {
      if (await removeInactive(file)) removed.add(file);
    }
  }

  const remaining = files.filter((file) => !removed.has(file)).sort(byLogAge);
  let total = remaining.reduce((sum, file) => sum + file.size, 0);
  for (const file of remaining) {
    if (total <= LOG_MAX_TOTAL_BYTES) break;
    if (await removeInactive(file)) total -= file.size;
  }

  async function removeInactive(file: LogFileInfo): Promise<boolean> {
    const path = join(dir, file.name);
    if (path === currentFile()) return false;
    try {
      await unlink(path);
      return true;
    } catch {
      return false;
    }
  }
}

/** Reapply configured retention after settings load, then cap the tree; early boot used the default window. */
export function reprunePersistedRetention(dir: string, retentionDays: number): string[] {
  if (retentionDays === LOG_RETENTION_DAYS) return [];
  const deleted = pruneOldLogs(dir, retentionDays);
  capLogTree(dir);
  return deleted;
}

function highestSequence(files: readonly string[], dateStr: string): number {
  let highest = 0;
  for (const name of files) {
    if (parseLogFileDate(name) === dateStr) highest = Math.max(highest, parseLogSeq(name));
  }
  return highest;
}

/** Reuse the highest under-cap sequence or advance when full. */
function resolveActiveSeq(dir: string, dateStr: string, maxBytes: number): number {
  let highest: number;
  try { highest = highestSequence(readdirSync(dir), dateStr); } catch { return 0; }
  const activePath = join(dir, seqFileName(dateStr, highest));
  try {
    if (existsSync(activePath) && statSync(activePath).size >= maxBytes) {
      return highest + 1;
    }
  } catch {
    /* On stat failure, reuse the highest sequence. */
  }
  return highest;
}

/** Append one record to the active file before returning. The log folder must exist. */
export function appendLogRecordSync(dir: string, record: Record<string, unknown>): void {
  const dateStr = utcDateKey();
  const path = join(dir, seqFileName(dateStr, resolveActiveSeq(dir, dateStr, LOG_MAX_BYTES)));
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: PRIVATE_FILE_MODE });
}

export interface LogFileSinkOptions {
  dir?: string;
  retentionDays?: number;
  maxBytes?: number;
}

export interface LogFileSink extends Omit<ReturnType<typeof createAsyncLogDestination>, "stream" | "write"> {
  write(chunk: string, countDrops?: boolean): void;
  destroy(): void;
  readonly currentFile: string;
}

/** Set private modes during creation; unrecoverable directory failure is handled by boot. */
export function createLogFileSink(options: LogFileSinkOptions = {}, onProgress?: () => void): LogFileSink {
  const dir = options.dir ?? join(aveHome(), "logs");
  const retentionDays = options.retentionDays ?? LOG_RETENTION_DAYS;
  const maxBytes = Math.min(options.maxBytes ?? LOG_MAX_BYTES, LOG_MAX_TOTAL_BYTES - LOG_MAX_BYTES);
  ensureLogDir(dir);
  pruneOldLogs(dir, retentionDays);
  capLogTree(dir);

  let pruning = false;
  let pruneRequested = false;
  const requestCap = (): void => {
    pruneRequested = true;
    if (pruning) return;
    pruning = true;
    void (async () => {
      try {
        while (pruneRequested) {
          pruneRequested = false;
          await capLogTreeAfterRoll(dir, () => active.currentFile);
        }
      } finally {
        pruning = false;
      }
    })().catch(() => {});
  };

  // Test the UTC day number in the hot path, formatting only when opening a file.
  const dayMs = 86_400_000;
  const fileDate = (day: number) => utcDateKey(new Date(day * dayMs));
  let day = Math.floor(Date.now() / dayMs);
  const date = fileDate(day);
  const seq = resolveActiveSeq(dir, date, maxBytes);
  let bytes = 0;
  try { bytes = statSync(join(dir, seqFileName(date, seq))).size; } catch { /* New or unavailable file. */ }
  let active = openLogDay(dir, date, seq, bytes, maxBytes, requestCap, onProgress);
  let closed = false;
  let dropped = 0;
  let queuedBytes = 0;
  let switching: Promise<void> | undefined;
  const queued: { day: number; chunk: string; count: boolean; bytes: number }[] = [];

  // A reopen can redirect already buffered records. Drain the old partition first
  // and isolate new records even if a size roll is in flight or the clock changes again.
  async function switchDays(): Promise<void> {
    try {
      while (queued.length) {
        await active.flush();
        const nextDay = queued[0].day;
        const nextDate = fileDate(nextDay);
        const highest = highestSequence(await readdir(dir), nextDate);
        const existing = await fsPromises.lstat(join(dir, seqFileName(nextDate, highest))).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (existing && !existing.isFile()) throw new Error("Log partition is not a file");
        const size = existing?.size ?? 0;
        const full = size >= maxBytes;
        const next = openLogDay(dir, nextDate, full ? highest + 1 : highest, full ? 0 : size, maxBytes, requestCap, onProgress);
        await once(next.stream, "ready");
        dropped += active.takeDropped();
        active.destroy();
        active = next;
        day = nextDay;
        let written = 0;
        for (const record of queued) {
          if (record.day !== day) break;
          active.write(record.chunk, record.count);
          queuedBytes -= record.bytes;
          written++;
        }
        queued.splice(0, written);
        requestCap();
      }
    } catch {
      // Never put records into the wrong day when the new partition is unavailable.
      for (const record of queued) if (record.count) dropped++;
      queued.length = 0;
      queuedBytes = 0;
      onProgress?.();
    } finally {
      switching = undefined;
      if (closed) active.destroy();
    }
  }

  return {
    async flush() {
      if (switching) await switching;
      await active.flush();
    },
    get pending() { return active.pending + queued.length; },
    get dropped() { return active.dropped + dropped; },
    takeDropped() {
      const count = active.takeDropped() + dropped;
      dropped = 0;
      return count;
    },
    get currentFile() { return active.currentFile; },
    write(chunk, count = true) {
      if (closed || !chunk) return;
      const today = Math.floor(Date.now() / dayMs);
      if (!switching && today === day) return active.write(chunk, count);
      const bytes = Buffer.byteLength(chunk);
      if (queuedBytes + bytes > LOG_MAX_BYTES) {
        if (count) {
          dropped++;
          onProgress?.();
        }
        return;
      }
      queued.push({ day: today, chunk, count, bytes });
      queuedBytes += bytes;
      switching ??= switchDays();
    },
    destroy() {
      closed = true;
      if (!switching) active.destroy();
    },
  };
}

function openLogDay(
  dir: string, dateStr: string, seq: number, activeBytes: number, maxBytes: number,
  requestCap: () => void, onProgress?: () => void,
): LogFileSink & Pick<ReturnType<typeof createAsyncLogDestination>, "stream"> {
  // Leave room for one full buffer to drain to the active file on a failed reopen.
  const hardMaxBytes = maxBytes + LOG_MAX_BYTES;
  let currentFile = join(dir, seqFileName(dateStr, seq));
  let closed = false;
  let nextFile: string | undefined;
  let retryRollAt: number | undefined;
  const destination = createAsyncLogDestination({
    dest: currentFile, sync: false, mode: PRIVATE_FILE_MODE, maxLength: LOG_MAX_BYTES,
  }, onProgress, (error) => {
    if (!nextFile || error.syscall !== "open" || error.path !== nextFile) return false;
    nextFile = undefined;
    retryRollAt ??= 0;
    // Settle reopen listeners while the old descriptor is still current.
    boom.emit("ready");
    if (!closed) boom.flush();
    return true;
  });
  const { stream: boom } = destination;

  const tryRoll = async (): Promise<void> => {
    if (closed || nextFile || activeBytes < maxBytes) return;
    if (retryRollAt !== undefined) {
      const now = performance.now();
      if (now < retryRollAt) return;
      retryRollAt = now + ROLLOVER_RETRY_INTERVAL_MS;
    }
    const path = join(dir, seqFileName(dateStr, seq + 1));
    nextFile = path;
    try {
      // On Windows, append-open can succeed on a directory and fail on the first write.
      if (process.platform === "win32") {
        const info = await fsPromises.stat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (closed || info?.isDirectory()) {
          nextFile = undefined;
          retryRollAt ??= 0;
          return;
        }
      }
      // Reopen waits for the in-flight write before sending buffered lines to the new file.
      boom.reopen(path);
    } catch {
      nextFile = undefined;
      retryRollAt ??= 0;
    }
  };
  boom.on("write", (bytes: number) => {
    activeBytes += bytes;
    void tryRoll();
  });
  boom.on("ready", () => {
    if (!nextFile) return;
    currentFile = nextFile;
    nextFile = undefined;
    retryRollAt = undefined;
    seq += 1;
    activeBytes = 0;
    requestCap();
  });
  return {
    stream: boom,
    flush: destination.flush,
    get pending() { return destination.pending; },
    get dropped() { return destination.dropped; },
    takeDropped: destination.takeDropped,
    get currentFile(): string {
      return currentFile;
    },
    write(chunk: string, countDrops?: boolean): void {
      if (closed) return;
      if (retryRollAt !== undefined) void tryRoll();
      destination.write(chunk, countDrops, hardMaxBytes - activeBytes);
    },
    destroy(): void {
      if (closed) return;
      closed = true;
      try {
        boom.end();
      } catch {
      }
    },
  };
}
