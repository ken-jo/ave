/** Reads the app's own log for a problem report and keeps only time, level, module and known fixed messages. */
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ErrorReportLogLine } from "../shared/error-report.js";
import { byLogAge, parseLogFileDate, parseLogSeq } from "./log-file-sink.js";

const TAIL_BYTES = 512 * 1024;
const LINES_MAX = 8;
/** Log lines of the minute before a problem belong to it. */
const BELONGS_MS = 60_000;
const LEVELS: Readonly<Record<number, ErrorReportLogLine["level"]>> = { 40: "warn", 50: "error", 60: "fatal" };
/** Modules are named by constants in this program; anything else in the field is dropped with its line. */
const MODULE = /^[a-z][a-z0-9-]{0,39}$/u;

/**
 * Messages, or their fixed beginnings, that are constants in this program. The report shows the constant and never the rest of the line,
 * which can hold what an error, a file or an extension said.
 */
export const REPORT_LOG_MESSAGES: readonly string[] = [
  "queryLoop: EARLY-EXIT(stream-error)",
  "queryLoop: EARLY-EXIT(context_error after token preflight)",
  "child process gone",
  "main window renderer process gone",
  "window failed to load",
  "startup error display failed",
  "boot: phase still pending",
  "boot: process confinement could not be checked",
  "boot: MCP holder demand could not be verified",
  "boot: MCP policy withdrawal failed",
  "git marketplace close after a failed start failed",
  "marketplace settings recheck failed",
  "contained plugin process end is not confirmed",
  "plugin process did not accept the signal",
  "round-cap finalize: provider error",
  "local API server failed to start (continuing boot)",
  "remote A2A receiver failed to start (continuing boot)",
  "Windows sandbox readiness failed",
  "shutdown: OS sandbox runtime reset did not finish before exit",
  "shutdown: force killed managed child process",
  "model catalog refresh check failed",
];

const RUN_ENDED: ReadonlySet<string> = new Set(["shutdown cleanup completed", "app will quit"]);

interface LogRecord { readonly time: number; readonly level: number; readonly pid: number; readonly module: string; readonly message: string }
export interface LogRuns { readonly current: readonly LogRecord[]; readonly previous: readonly LogRecord[] }

function readTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, bytes));
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, read);
  } finally {
    closeSync(fd);
  }
}

function parseRecord(line: string): LogRecord | null {
  try {
    const { time, level, pid, module, msg } = JSON.parse(line) as Record<string, unknown>;
    if (typeof time !== "number" || typeof level !== "number" || typeof pid !== "number") return null;
    return { time, level, pid, module: typeof module === "string" ? module : "", message: typeof msg === "string" ? msg : "" };
  } catch {
    return null; // The first line of a tail is usually cut.
  }
}

/** The records of this process and of the app run before it, from the newest log files. */
export function readLogRuns(dir: string, pid: number): LogRuns {
  const records: LogRecord[] = [];
  try {
    const files = readdirSync(dir).flatMap((name) => {
      const dateStr = parseLogFileDate(name);
      return dateStr ? [{ name, dateStr, seq: parseLogSeq(name) }] : [];
    }).sort(byLogAge).slice(-2);
    for (const file of files) records.push(...readTail(join(dir, file.name), TAIL_BYTES).split("\n").flatMap((line) => parseRecord(line) ?? []));
  } catch {
    // Without a readable log the report has no log lines.
  }
  const ownStart = records.findIndex((record) => record.pid === pid);
  const before = ownStart < 0 ? records : records.slice(0, ownStart);
  const previousPid = before.at(-1)?.pid;
  return {
    current: records.filter((record) => record.pid === pid),
    previous: before.filter((record) => record.pid === previousPid),
  };
}

function newestDump(dir: string): number {
  let newest = 0;
  try {
    for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      if (entry.endsWith(".dmp")) newest = Math.max(newest, statSync(join(dir, entry)).mtimeMs);
    }
  } catch {
    // No folder or a dump removed meanwhile: what was seen so far decides.
  }
  return newest;
}

/** A run crashed when it never logged its end and left a crash dump. A forced stop or a power cut leaves no dump. */
export function endedInCrash(previous: LogRuns["previous"], dumpDir: string): boolean {
  const start = previous[0];
  if (!start || previous.some((record) => RUN_ENDED.has(record.message))) return false;
  return newestDump(dumpDir) >= start.time;
}

/** The last warnings and errors, up to and including `at` when given. */
export function reportLogLines(records: readonly LogRecord[], at?: number): ErrorReportLogLine[] {
  const until = at ?? records.at(-1)?.time ?? 0;
  return records.flatMap((record) => {
    const level = LEVELS[record.level];
    if (!level || !MODULE.test(record.module) || record.time > until || record.time < until - BELONGS_MS) return [];
    const message = REPORT_LOG_MESSAGES.find((known) => record.message.startsWith(known));
    return [{ time: record.time, level, module: record.module, ...(message && { message }) }];
  }).slice(-LINES_MAX);
}
