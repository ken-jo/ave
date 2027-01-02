import { randomBytes } from "node:crypto";
import { isRecord } from "../shared/is-record.js";
import { isValidSessionId } from "../shared/session-id.js";
import { SESSION_SEARCH_LIMIT } from "../shared/session-search.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import type { IndexedSessionInput, SessionSearchIndexHit, SessionSearchIndexQueryOptions } from "./session-search-index.js";
import type { bindWindowsSessionSearch } from "../shared/ave-home-configuration-access.js";

export type SearchOwner = NonNullable<ReturnType<typeof bindWindowsSessionSearch>>;
type Projection = IndexedSessionInput | { remove: string };

// A batch may contain several commands. Serialize at the transaction boundary,
// including reads, so a queued command never observes an unpublished generation.
let pending: Promise<void> | undefined;
let publication: Promise<void> | undefined;
let finishPublication: (() => void) | undefined;

function finishTransaction(): void {
  finishPublication?.();
  finishPublication = undefined;
  publication = undefined;
}

export function runWindowsIndex<T>(work: () => Promise<T>): Promise<T> {
  const result = pending ? pending.then(work) : work();
  const tail = result.then(finishTransaction, finishTransaction);
  pending = tail;
  void tail.then(() => { if (pending === tail) pending = undefined; });
  return result;
}

/** Do not wait for a read, an inventory pass, a rebuild or the rest of the queue. */
export function activeWindowsPublication(): Promise<void> | undefined {
  return publication;
}

export async function windowsIndexIdle(): Promise<void> {
  while (pending) await pending;
}

export async function publishWindowsIndex(owner: SearchOwner, current: (phase?: "begin" | "seal") => void, rebuild: boolean,
  changes: Iterable<Projection>, generation?: string): Promise<void> {
  const token = randomBytes(16).toString("hex");
  let started = false;
  const send = async (op: string, body?: object) => {
    const message = JSON.stringify({ op, token, ...body });
    if (Buffer.byteLength(message) > 3 * 1024 * 1024) invalid();
    current(op === "begin" || op === "seal" ? op : undefined);
    // The owner starts copying the index at begin. Include that work and
    // marker retirement in the same bounded wait, never the queued successor.
    if (op === "begin") {
      started = true;
      if (!rebuild && generation === undefined) publication = new Promise<void>(resolve => { finishPublication = resolve; });
    }
    if (await owner.update(message) !== "ok") invalid();
    current();
  };
  let count = 0;
  let sequence = 0;
  let rows: Projection[] = [];
  let bytes = 0;
  const flush = async () => {
    if (rows.length) await send("rows", { sequence: sequence++, rows });
    rows = [];
    bytes = 0;
  };
  try {
    await send("begin", { rebuild, generation });
    for (const row of changes) {
      // Six bytes per UTF-16 unit covers every JSON escape. Never split a pair.
      if ("content" in row && row.content.length > 384 * 1024) {
        await flush();
        for (let start = 0; start < row.content.length;) {
          let end = Math.min(start + 384 * 1024, row.content.length);
          if (end < row.content.length && /[\ud800-\udbff]/u.test(row.content.charAt(end - 1))) end--;
          await send("part", { sequence: sequence++, content: row.content.slice(start, end) });
          start = end;
        }
        rows.push({ ...row, content: "" });
        await flush();
      } else {
        const size = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (rows.length === 512 || bytes + size > 2 * 1024 * 1024) await flush();
        rows.push(row);
        bytes += size;
      }
      count++;
    }
    await flush();
    await send("seal", { sequence, count });
    await send("commit");
  } catch (error) {
    // A revoked caller can release its own stage, never publish it.
    if (started) await owner.update(JSON.stringify({ op: "abort", token })).catch(() => {});
    throw error;
  }
}

function invalid(): never {
  throw new Error("Session index read unavailable");
}

function excerpt(value: unknown, like: boolean): string {
  if (!like) return typeof value === "string" ? value : invalid();
  // 2 Unicode scalar values, a radius of 100 UTF-16 units, and two ellipses.
  // Keep lone surrogates intact where the excerpt splits a pair.
  if (!Array.isArray(value) || value.length > 206 || !value.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff)) invalid();
  return String.fromCharCode(...value);
}

export async function readWindowsSearchIndex(read: (request: string) => Promise<string>, rawQuery: string,
  options: Omit<SessionSearchIndexQueryOptions, "limit">): Promise<{ hits: SessionSearchIndexHit[]; gaps: string[] }> {
  const query = rawQuery.trim();
  const kind = options.kind ?? "main";
  const like = [...query].length === 2;
  const request = JSON.stringify({
    query, kind, routineId: options.routineId, projectRoot: options.projectRoot, includeUnscoped: options.includeUnscoped === true,
  });
  if (Buffer.byteLength(request) > 64 * 1024) invalid();
  const raw = await read(request);
  if (Buffer.byteLength(raw) > 6 * 1024 * 1024) invalid();
  const result = parseStrictJsonText(raw, {
    maxDepth: 6, forbiddenKeys: new Set(), nullPrototypeObjects: true, rejectNonFiniteNumbers: true, fail: invalid,
  });
  if (!isRecord(result) || Object.keys(result).length !== 2 || !Array.isArray(result.hits) || result.hits.length > SESSION_SEARCH_LIMIT
    || !Array.isArray(result.gaps) || !result.gaps.every(isValidSessionId)
    || (result.hits.length === SESSION_SEARCH_LIMIT && result.gaps.length > 0)) invalid();
  const hits = result.hits.map((row): SessionSearchIndexHit => {
    if (!isRecord(row) || Object.keys(row).length !== 5 || !isValidSessionId(row.sessionId)
      || typeof row.title !== "string" || typeof row.timestamp !== "string"
      || (row.sessionKind !== "main" && row.sessionKind !== "routine" && row.sessionKind !== "subagent")
      || (kind !== "all" && row.sessionKind !== kind)) invalid();
    return {
      sessionId: row.sessionId, ...(row.title ? { title: row.title } : {}),
      matchedMessage: excerpt(row.matchedMessage, like), timestamp: row.timestamp, sessionKind: row.sessionKind,
    };
  });
  return { hits, gaps: result.gaps };
}
