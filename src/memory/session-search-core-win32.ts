import { isRecord } from "../shared/is-record.js";
import { isValidSessionId } from "../shared/session-id.js";
import { SESSION_SEARCH_LIMIT } from "../shared/session-search.js";
import { parseStrictJsonText } from "../shared/strict-json.js";
import type { SessionSearchIndexHit, SessionSearchIndexQueryOptions } from "./session-search-index.js";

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
