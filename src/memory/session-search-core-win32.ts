import { beginIndexPublication } from "./session-index-queue.js";
import { randomBytes } from "node:crypto";
import { isRecord } from "../shared/is-record.js";
import { isValidSessionId } from "../shared/session-id.js";
import { SESSION_SEARCH_LIMIT } from "../shared/session-search.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import type { IndexedSessionInput, SessionSearchIndexHit, SessionSearchIndexQueryOptions } from "./session-search-index.js";
import type { bindWindowsSessionSearch } from "../shared/ave-home-configuration-access.js";

export type SearchOwner = NonNullable<ReturnType<typeof bindWindowsSessionSearch>>;
type Projection = IndexedSessionInput | { remove: string };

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
      if (!rebuild && generation === undefined) beginIndexPublication();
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

/** Ranking is a hint. A lost owner still invalidates the entire read. */
export async function readWindowsSessionCatalog(owner: SearchOwner, names: string[]) {
  owner.current();
  try {
    const raw = await owner.read('{"catalog":"sessions-v1"}');
    if (raw === "null" || raw === "false") return;
    return decodeSessionCatalog(raw, names);
  } catch {
    return undefined;
  } finally {
    owner.current();
  }
}

function decodeSessionCatalog(raw: string, names: string[]) {
  if (Buffer.byteLength(raw) > 6 * 1024 * 1024) invalid();
  const result = parseStrictJsonText(raw, {
    maxDepth: 4, maxArrayItems: 20_000, maxNodes: 80_003, maxObjectMembers: 0, forbiddenKeys: new Set(),
    nullPrototypeObjects: true, rejectNonFiniteNumbers: true, fail: invalid,
  });
  if (!Array.isArray(result) || result.length !== 2 || result[0] !== names.length) return invalid();
  const rows = result[1];
  if (!Array.isArray(rows) || rows.length < Math.min(names.length, 128)) return invalid();
  const expected = new Set(names);
  const files = rows.map(row => {
    if (!Array.isArray(row) || row.length !== 3) return invalid();
    const [id, size, time] = row;
    if (typeof id !== "string" || !isValidSessionId(id) || !Number.isSafeInteger(size) || size < 0
      || !Number.isSafeInteger(time) || Math.abs(time) > 8_640_000_000_000_000) return invalid();
    if (!expected.delete(`${id}.jsonl`)) return invalid();
    return { id, size, modifiedAt: new Date(time) };
  });
  return files;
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
