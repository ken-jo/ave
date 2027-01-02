import { hash } from "node:crypto";
import { lstatSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPathError } from "../lib/atomic-file.js";
import { isValidSessionId } from "../shared/session-id.js";
import { SESSION_SEARCH_LIMIT, type SessionSearchUnanswered } from "../shared/session-search.js";
import { regularTranscript, scanTranscriptRows } from "./large-session-resume.js";
import { historyRevision } from "./session-history-page.js";
import { checkVersion } from "./session-jsonl.js";
import type { Checkpoint, SessionMetadata, SessionSearchEntry } from "./session-repository.js";
import { isScheduleRunRecord } from "./session-scan.js";
import { sessionSearchExcerpt } from "./session-search-excerpt.js";

type Archive = Pick<Checkpoint, "archivedHistory" | "compactNum">;

// Hash exact JS code units (including unpaired surrogates). Keep no query or transcript text.
function queryKey(text: string) {
  return hash("sha256", Buffer.from(text, "utf16le"));
}

/** Enumerate checkpoint folders once on demand, including archives from an earlier installation. */
export class ArchivedSearchSources {
  private known = new Set<string>();
  private discovered = false;
  private readonly cursors = new Map<string, Array<{ key: string; length: number; start: number }>>();

  // Prefix comparison is on the actual normalized needles. Any row matching the
  // longer needle must contain the old one. Re-read the first possible row itself.
  resumeAt(copy: string, needle: string): number {
    let start = 0;
    for (const prior of this.cursors.get(copy) ?? []) {
      if (prior.start > start && needle.length >= prior.length && queryKey(needle.slice(0, prior.length)) === prior.key) {
        start = prior.start;
      }
    }
    return start;
  }

  remember(copy: string, needle: string, start: number) {
    if (!start || needle.length > 320) return;
    // Keep a few distinct searches so backspacing can reuse an earlier, shorter prefix.
    const key = queryKey(needle);
    const recent = this.cursors.get(copy)?.filter(cursor => cursor.key !== key).slice(-3) ?? [];
    recent.push({ key, length: needle.length, start });
    this.cursors.delete(copy);
    this.cursors.set(copy, recent);
    if (this.cursors.size > 128) {
      const oldest = this.cursors.keys().next();
      if (!oldest.done) this.cursors.delete(oldest.value);
    }
  }

  add(sessionId: string) {
    this.known.add(sessionId);
  }

  async list(root: string, check: () => void, hasArchive: (id: string) => boolean) {
    if (!this.discovered) {
      try {
        for await (const entry of await opendir(root)) {
          check();
          if (entry.isDirectory() && isValidSessionId(entry.name) && hasArchive(entry.name)) this.add(entry.name);
        }
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
      }
      this.discovered = true;
    }
    return this.known;
  }
}

interface HistorySearch {
  sessions: string;
  checkpoints: string;
  query: string;
  matches: SessionSearchEntry[];
  large: Set<string>;
  archives: ArchivedSearchSources;
  metadata: (id: string) => SessionMetadata | null | undefined;
  allowed: (metadata: SessionMetadata | null, id: string) => boolean;
  latestArchive: (id: string) => Archive | undefined;
  text: (row: unknown) => string;
  assertLive: () => void;
  signal?: AbortSignal;
}

/** Search the authoritative rows only. Bound retained text and release the descriptor at the first match. */
async function snippet(path: string, sessionId: string, request: HistorySearch, check: () => void, archive?: Archive) {
  const version = regularTranscript(path);
  const copy = archive?.archivedHistory?.copy;
  if (archive && copy !== historyRevision(sessionId, version)) throw new Error("Archive changed");
  const needle = request.query.trim().toLowerCase();
  // Lowercasing cannot produce these literal characters. Reject misses on the
  // projected text before allocating a lowercased copy of a large tool result.
  const literal = needle.match(/[0-9._\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}-]+/u)?.[0];
  let nextCheck = 0;
  let match: string | undefined;
  // Only sealed archive revisions qualify. A completed miss excludes the whole file.
  const from = copy ? request.archives.resumeAt(copy, needle) : 0;
  const progressInterval = 32 * 1024 * 1024;
  let nextProgress = from + progressInterval;
  let firstPossible = Number(version.size);
  await scanTranscriptRows(path, version, (row, start) => {
    if (start >= nextCheck) {
      check();
      nextCheck = start + 1024 * 1024;
      // Typing can supersede a scan. Only the already searched prefix of
      // this exact archive is excluded. Always start again at this row.
      if (copy && request.signal && start >= nextProgress) {
        checkVersion(version, regularTranscript(path));
        request.archives.remember(copy, needle, start);
        nextProgress = start + progressInterval;
      }
    }
    if (isScheduleRunRecord(row)) return true;
    const text = request.text(row);
    if (literal && !text.includes(literal)) return true;
    const offset = text.toLowerCase().indexOf(needle);
    if (offset < 0) return true;
    checkVersion(version, regularTranscript(path));
    firstPossible = start;
    match = sessionSearchExcerpt(text, offset, Math.min(needle.length, 320), 80);
    return false;
  }, request.signal, undefined, from);
  if (copy) {
    check();
    request.archives.remember(copy, needle, firstPossible);
  }
  return match;
}

export async function searchLargeHistory(request: HistorySearch): Promise<SessionSearchEntry[] | SessionSearchUnanswered> {
  const { matches, large, archives, metadata, latestArchive } = request;
  const check = () => {
    request.signal?.throwIfAborted();
    request.assertLive();
  };
  let incomplete = false;
  try {
    check();
    if (matches.length >= SESSION_SEARCH_LIMIT) return matches;
    const namesArchive = (id: string): boolean => {
      try {
        return !!metadata(id)?.checkpoints?.some(c => c.archivedHistory);
      } catch {
        // Kept, so the search below counts as incomplete for this one chat.
        return true;
      }
    };
    const archived = await archives.list(request.checkpoints, check, id => namesArchive(id)
      || !!lstatSync(join(request.checkpoints, id, "history-pending.json"), { throwIfNoEntry: false }));
    const matched = new Set(matches.map(hit => hit.sessionId));
    for (const id of new Set([...large, ...archived])) {
      check();
      if (matched.has(id) || !isValidSessionId(id)) continue;
      try {
        const scope = metadata(id);
        if (scope === undefined || !request.allowed(scope, id)) continue;
        const path = join(request.sessions, `${id}.jsonl`);
        if (!large.has(id) && !lstatSync(path, { throwIfNoEntry: false })) {
          archived.delete(id);
          continue;
        }
        const version = regularTranscript(path);
        let matchedMessage = large.has(id) ? await snippet(path, id, request, check) : undefined;
        if (!matchedMessage && archived.has(id)) {
          const sources = new Map<number, Archive>();
          for (const item of [...(scope?.checkpoints ?? []), latestArchive(id)]) {
            if (item?.archivedHistory && item.compactNum !== undefined && Number.isSafeInteger(item.compactNum)) {
              sources.set(item.compactNum, item);
            }
          }
          for (const [number, item] of sources) {
            check();
            const snapshot = join(request.checkpoints, id, `${number}.jsonl`);
            matchedMessage = await snippet(snapshot, id, request, check, item);
            if (matchedMessage) break;
          }
        }
        checkVersion(version, regularTranscript(path));
        if (!matchedMessage) continue;
        const current = metadata(id);
        if (current === undefined) continue;
        if (!request.allowed(current, id)) return { unanswered: "busy" };
        matches.push({ sessionId: id, sessionKind: scope?.sessionKind ?? "main",
          timestamp: version.mtime.toISOString(), matchedMessage });
        if (matches.length >= SESSION_SEARCH_LIMIT) break;
      } catch {
        incomplete = true;
      }
    }
    check();
  } catch {
    try { check(); } catch { return { unanswered: "busy" }; }
    incomplete = true;
  }
  return incomplete && !matches.length ? { unanswered: "unavailable" } : matches;
}
