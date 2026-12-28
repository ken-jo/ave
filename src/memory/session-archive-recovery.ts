import { closeSync, fstatSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { withBoundAtomicWrite, writeUtf8FileAtomic } from "../lib/atomic-file.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { SYNC_UI_BLOCKING_ATTEMPTS } from "../lib/transient-fs-lock-retry.js";
import { bindAveHomeAuthority, openNonblockingReadOnlyFileSync } from "../shared/ave-home-authority.js";
import { isRecord } from "../shared/is-record.js";
import { mergeScheduleRunRecords, type ScheduleRunRecord } from "../shared/routines-types.js";
import { regularTranscript } from "./large-session-resume.js";
import { type ArchivedHistory, historyRevision } from "./session-history-page.js";
import { checkVersion, readExactly } from "./session-jsonl.js";

export function parseArchivedHistory(a: unknown): ArchivedHistory | undefined {
  return isRecord(a) && typeof a.end === "number" && Number.isSafeInteger(a.end) && a.end > 0
    && typeof a.source === "string" && /^[a-f0-9]{64}$/.test(a.source)
    && typeof a.copy === "string" && /^[a-f0-9]{64}$/.test(a.copy)
    ? { source: a.source, copy: a.copy, end: a.end } : undefined;
}

// The archive number can differ from the compact number in the retained summary.
// Bind the link to the exact first message on disk, allowing later turns to append.
function seal(compactNum: number, archive: ArchivedHistory, start: number, row: Buffer) {
  return sha256Hex([compactNum, archive.source, archive.copy, archive.end, start, sha256Hex(row)].join(":"));
}

export function stageArchiveLink(path: string, compactNum: number, archive: ArchivedHistory,
  first: unknown, schedules: ScheduleRunRecord[]) {
  let start = 0;
  for (const row of mergeScheduleRunRecords([first], schedules, record => record)) {
    if (row === first) break;
    start += Buffer.byteLength(JSON.stringify(row)) + 1;
  }
  const bytes = Buffer.from(`${JSON.stringify(first)}\n`);
  const link = JSON.stringify({
    compactNum, archive, start, length: bytes.length, seal: seal(compactNum, archive, start, bytes),
  });
  // The transcript lock spans publication. Keep its retry budget but yield
  // the main thread while a Windows reader briefly holds the prior link.
  return withBoundAtomicWrite(path, bindAveHomeAuthority(path), () =>
    writeUtf8FileAtomic(path, link, undefined, SYNC_UI_BLOCKING_ATTEMPTS));
}

function readRange(path: string, start: number, length: number) {
  const version = regularTranscript(path);
  if (BigInt(start) + BigInt(length) > version.size) throw new Error("Incomplete archive link");
  const fd = openNonblockingReadOnlyFileSync(path);
  try {
    checkVersion(version, fstatSync(fd, { bigint: true }));
    const data = Buffer.allocUnsafe(length);
    readExactly(fd, data, length, start);
    checkVersion(version, regularTranscript(path));
    return data;
  } finally {
    closeSync(fd);
  }
}

export function pendingArchiveLink(root: string, sessionId: string, transcript: string, latest: number) {
  const dir = join(root, sessionId);
  const path = join(dir, "history-pending.json");
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1024 || !lstatSync(root).isDirectory() || !lstatSync(dir).isDirectory()) return;
    const link: unknown = JSON.parse(readRange(path, 0, stat.size).toString("utf8"));
    if (!isRecord(link)) return;
    const { compactNum, start, length } = link;
    const archive = parseArchivedHistory(link.archive);
    if (!archive || typeof compactNum !== "number" || !Number.isSafeInteger(compactNum) || compactNum <= latest
      || typeof start !== "number" || !Number.isSafeInteger(start) || start < 0
      || typeof length !== "number" || !Number.isSafeInteger(length) || length <= 0 || length > 32 * 1024 * 1024 + 1) return;
    const copy = regularTranscript(join(dir, `${compactNum}.jsonl`));
    if (archive.end >= copy.size || historyRevision(sessionId, copy) !== archive.copy
      || historyRevision(sessionId, regularTranscript(transcript)) === archive.source) return;
    if (link.seal !== seal(compactNum, archive, start, readRange(transcript, start, length))) return;
    return { compactNum, archivedHistory: archive };
  } catch {
    // Interruption, removal or a damaged link must never authorize a guessed snapshot.
    return;
  }
}
