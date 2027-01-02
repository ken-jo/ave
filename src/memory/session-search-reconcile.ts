import { setImmediate as yieldToHost } from "node:timers/promises";
import { closeSync, fstatSync, type BigIntStats } from "node:fs";
import { openNonblockingReadOnlyFileSync, openReadOnlyDirectory } from "../shared/ave-home-authority.js";
import { checkVersion, readExactly } from "./session-jsonl.js";
import { isValidSessionId } from "../shared/session-id.js";

// Only foreground contention can schedule a fresh attempt. A refused command,
// malformed page or unverified source must never replay a publication.
export class SearchReconciliationInterrupted extends Error {}

// Limit temporary memory and keep an untrusted or changing index from making
// the background pass run forever. A partial read never authorizes a repair.
const MAX_IDS = 100_000;
const PAGE = 128;

export async function missingSessionIds(
  sessions: string, current: () => void, read: (afterRowId: string) => unknown,
): Promise<Set<string>> {
  current();
  const missing = new Set<string>();
  let files = 0;
  for await (const entry of await openReadOnlyDirectory(sessions)) {
    files++;
    if (files % PAGE === 0) {
      await yieldToHost();
      current();
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const id = entry.name.slice(0, -6);
    if (isValidSessionId(id)) missing.add(id);
    if (missing.size > MAX_IDS) throw new Error("Session directory exceeds reconciliation limit");
  }
  let after = 0n;
  let scanned = 0;
  while (missing.size) {
    await yieldToHost();
    current();
    const rows = await read(after.toString());
    current();
    if (!Array.isArray(rows) || rows.length > PAGE || scanned + rows.length > MAX_IDS) {
      throw new Error("Invalid session index page");
    }
    scanned += rows.length;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || !/^[1-9][0-9]{0,18}$/.test(row[0])
        || !isValidSessionId(row[1]) || row[1].length > 249) throw new Error("Invalid session index entry");
      const key = BigInt(row[0]);
      if (key <= after || key > 0x7fff_ffff_ffff_ffffn) throw new Error("Invalid session index cursor");
      after = key;
      missing.delete(row[1]);
    }
    // Empty, corrupt and uninitialized indexes belong to ordinary boot recovery.
    if (!scanned) throw new Error("Session index disappeared during reconciliation");
    if (rows.length < PAGE) break;
  }
  return missing;
}

export function hasExcessiveSearchRows(raw: string): boolean {
  let cursor = 0;
  for (let line = 0; line < 2048; line++) {
    const end = raw.indexOf("\n", cursor);
    if (end < 0) return false;
    cursor = end + 1;
  }
  return cursor < raw.length;
}

// The caller limits the snapshot size before opening. A path replacement
// cannot turn a small, bounded read into a synchronous full-history load.
export function readSearchSource(path: string, expected: BigIntStats): string {
  const fd = openNonblockingReadOnlyFileSync(path);
  try {
    checkVersion(expected, fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(expected.size));
    readExactly(fd, bytes, bytes.length, 0);
    checkVersion(expected, fstatSync(fd, { bigint: true }));
    return bytes.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
