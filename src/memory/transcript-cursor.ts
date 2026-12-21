import { reportedTab } from "../shared/transcript-projection.js";
import { isRecord } from "../shared/is-record.js";
import type { ScheduleRunRecord } from "../shared/routines-types.js";
import { derivedRowId, legacyRowId, type SessionRepository } from "./session-repository.js";
import { isScheduleRunRecord, messageId, storedSchedule } from "./session-scan.js";
import { orderToolResultRows, recoverInterruptedTurn } from "./session-turn-journal.js";
import { BLOCK, check, digest, type Directory, fingerprint, get, type IndexRoot, randomId, TranscriptIndexError } from "./transcript-index-format.js";
import { readAt } from "./transcript-index-format.js";

export type TranscriptSource = ReturnType<SessionRepository["transcriptSource"]>;
export type CursorRequest = { kind: "latest" } | { kind: "before" | "after" | "around"; cursor: string };
export type LocateTarget = { messageId: string; occurrence?: number } | { turn: number }
  | { tab: string; opener: number; runStartedAt: number }
  | { rank: number; kind: "user" | "star" | "answer" };
export interface Address { kind: "address"; cursor: string; turn: number; ordinal: number }
export interface TurnRange {
  start: number; end: number; before: string; after: string; eof: boolean;
  messages: unknown[]; schedules: ScheduleRunRecord[];
  rows: { ordinal: number; turn: number; group?: number; order: number; flags: number }[];
  dependencies: { ordinal: number; message: unknown; group: number; order: number; review: boolean }[];
  sourceBytes: number; indexBytes: number;
}

export const ROW_FLAGS = {
  checkpoint: 1, journal: 2, committed: 4, synthetic: 8, lf: 16, cr: 32, start: 64, answer: 128,
  steering: 256, imported: 512, divider: 1024, assistant: 2048, result: 4096, capture: 8192,
} as const;

export function toolIds(row: unknown): string[] {
  if (!isRecord(row)) return [];
  if (row.role === "tool_result" && typeof row.toolUseId === "string") return [row.toolUseId];
  return row.role === "assistant" && Array.isArray(row.toolCalls) ? row.toolCalls.map(call => call.id) : [];
}

export class RangeReader {
  private blocks = new Map<string, Buffer>();
  sourceBytes = 0;
  private total = 0;
  constructor(readonly dir: Directory, readonly root: IndexRoot, readonly source: TranscriptSource,
    private normalize: (row: unknown) => unknown, private onRead?: (start: number, end: number) => void) {}

  seed(start: number, bytes: Buffer) {
    this.blocks.set(`0:${start / BLOCK}`, bytes);
  }

  span(start: number, end: number, checkpoint = false) {
    const src = this.root.sources[checkpoint ? 3 : 0];
    const path = checkpoint ? this.source.checkpoint : this.source.path;
    check(src && path && start <= end && end <= src.size);
    check(end - start <= 32 * 1024 * 1024, "resource");
    const parts: Buffer[] = [];
    for (let pos = start; pos < end;) {
      const num = Math.floor(pos / BLOCK), offset = num * BLOCK;
      const key = `${Number(checkpoint)}:${num}`;
      let bytes = this.blocks.get(key);
      if (!bytes) {
        const stop = Math.min(src.size, Math.ceil(end / BLOCK) * BLOCK, offset + 1024 * 1024);
        const range = readAt(path, offset, stop - offset, src);
        this.sourceBytes += range.length;
        this.onRead?.(offset, stop);
        for (let i = 0; i < range.length; i += BLOCK) {
          const block = range.subarray(i, i + BLOCK);
          if (this.blocks.has(`0:${num + i / BLOCK}`) && !checkpoint) continue;
          const stored = this.dir.at(checkpoint ? "checkpoints" : "blocks", num + i / BLOCK);
          check(digest(block) === stored.toString("hex", 8), "stale");
          if (this.blocks.size >= 64) this.blocks.delete(this.blocks.keys().next().value ?? "");
          this.blocks.set(`${Number(checkpoint)}:${num + i / BLOCK}`, block);
          if (i === 0) bytes = block;
        }
      }
      check(bytes);
      parts.push(bytes.subarray(pos - offset, end - offset));
      pos = offset + bytes.length;
    }
    return (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString("utf8");
  }

  message(b: Buffer, original = false) {
    const index = get(b, 0), start = get(b, 8), end = get(b, 16), flags = b.readUInt32LE(64);
    const text = this.span(start, end, !!(flags & ROW_FLAGS.checkpoint));
    let row: unknown;
    if (flags & ROW_FLAGS.journal) {
      const journal = this.source.journal;
      check(journal);
      const seed = text.split("\n").flatMap(line => {
        try {
          const parsed = JSON.parse(line);
          return isScheduleRunRecord(parsed) ? [] : [parsed];
        } catch { return []; }
      });
      const recovered = recoverInterruptedTurn(seed, flags & ROW_FLAGS.committed
        ? { v: 1, startedAt: journal.startedAt } : journal,
      key => derivedRowId(this.source.sessionId, key), { toolResultUnknown: this.source.recoveryText });
      row = orderToolResultRows(recovered)[get(b, 24)];
    } else row = JSON.parse(text);
    row = this.normalize(row);
    check(isRecord(row));
    const meta = isRecord(row.meta) ? row.meta : {};
    check(!!meta.outputArtifact === !!(flags & ROW_FLAGS.capture), "stale");
    if (original) return row;
    if (flags & ROW_FLAGS.synthetic) {
      let remaining = b.readUInt32LE(68);
      const id = legacyRowId(this.source.sessionId, index, { has: () => remaining-- > 0 });
      row = { ...row, meta: { ...meta, messageId: id } };
    }
    const id = messageId(row);
    check(id && fingerprint(id) === b.readBigUInt64LE(40));
    return row;
  }

  *postings(id: string) {
    for (const link of this.dir.range("tools", fingerprint(id))) {
      const ordinal = get(link, 8);
      const message = this.message(this.dir.at("rows", ordinal));
      if (toolIds(message).includes(id)) yield {
        ordinal, message, group: get(link, 16), order: link.readUInt32LE(24), review: !!link[28],
      };
    }
  }

  charge(b: Buffer) {
    this.total += get(b, 16) - get(b, 8);
    check(this.total <= 32 * 1024 * 1024, "resource");
  }
}

// Tokens live only in the snapshot that issued them. Dropping an old token requires a fresh locate.
export class Cursors {
  private records = new Map<string, { turn: number; ordinal: number; side: string; occurrence: number }>();
  private issue(turn: number, ordinal: number, side: string, occurrence = 0) {
    const token = randomId();
    if (this.records.size >= 2048) this.records.delete(this.records.keys().next().value ?? "");
    this.records.set(token, { turn, ordinal, side, occurrence });
    return token;
  }

  locate(reader: RangeReader, target: LocateTarget): Address | { kind: "gone" } {
    const { dir, root } = reader;
    function valid(n: number) { check(Number.isSafeInteger(n) && n >= 0, "cursor"); }
    const found = (turn: number, ordinal: number, occurrence = 0): Address => ({
      kind: "address", cursor: this.issue(turn, ordinal, "around", occurrence), turn, ordinal,
    });
    if ("messageId" in target) {
      const occurrence = target.occurrence ?? 0;
      valid(occurrence);
      let seen = 0;
      const duplicates = occurrence > 0;
      for (const entry of dir.range(duplicates ? "claims" : "ids", fingerprint(target.messageId))) {
        const ordinal = get(entry, 8), b = dir.at("rows", ordinal);
        if (messageId(reader.message(b, duplicates)) === target.messageId && seen++ === occurrence - Number(duplicates)) {
          return found(get(b, 32), ordinal, occurrence);
        }
      }
    } else if ("tab" in target) {
      valid(target.opener);
      check(Number.isFinite(target.runStartedAt), "cursor");
      let latest: { turn: number; ordinal: number } | undefined;
      for (const entry of dir.range("navigation", fingerprint(target.tab))) {
        const ordinal = get(entry, 8);
        if (ordinal < target.opener || !(entry.readDoubleLE(16) >= target.runStartedAt)) continue;
        if (!latest && ordinal !== target.opener) break;
        const row = dir.at("rows", ordinal);
        const page = reportedTab(reader.message(row));
        if (page?.tab !== target.tab) continue;
        check(Number(page.resets) === entry[24]);
        if (latest && page.resets) break;
        latest = { turn: get(row, 32), ordinal };
      }
      if (latest) return found(latest.turn, latest.ordinal);
    } else if ("turn" in target) {
      valid(target.turn);
      if (target.turn < root.totals[0]) {
        const first = get(dir.at("turns", target.turn), 8);
        reader.message(dir.at("rows", first));
        return found(target.turn, first);
      }
    } else {
      const column = target.kind === "star" ? 2 : target.kind === "user" ? 3 : 4;
      let rank = target.rank;
      valid(rank);
      const tree = dir.trees.get("turns");
      if (tree && rank < tree.totals[column]) {
        let node = tree;
        while (node.level) {
          const next = dir.children(node).find(c => {
            if (rank < c.totals[column]) return true;
            rank -= c.totals[column];
            return false;
          });
          check(next);
          node = next;
        }
        for (const turn of dir.leaf(node)) {
          const n = get(turn, 16 + 8 * column);
          if (rank >= n) { rank -= n; continue; }
          for (const row of dir.range("rows", get(turn, 8), get(turn, 16) - 1)) {
            const mask = target.kind === "answer" ? ROW_FLAGS.answer : target.kind === "user"
              ? ROW_FLAGS.start : ROW_FLAGS.start | ROW_FLAGS.answer;
            if ((row.readUInt32LE(64) & mask) && !(row.readUInt32LE(64) & ROW_FLAGS.imported) && !rank--) {
              reader.message(row);
              return found(get(turn, 0), get(row, 0));
            }
          }
          throw new TranscriptIndexError("corrupt");
        }
      }
    }
    return { kind: "gone" };
  }

  read(reader: RangeReader, request: CursorRequest, limit = 16): TurnRange {
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 256, "cursor");
    const { root, dir } = reader;
    const count = root.totals[0];
    let end = count, start = Math.max(0, end - limit);
    if (request.kind !== "latest") {
      const address = this.records.get(request.cursor);
      check(address?.side === request.kind, "cursor");
      if (request.kind === "before") {
        end = address.turn;
        start = Math.max(0, end - limit);
      } else {
        start = request.kind === "after" ? address.turn : Math.max(0, Math.min(count - limit, address.turn - Math.floor(limit / 2)));
        end = Math.min(count, start + limit);
      }
    }
    const boundary = (turn: number) => turn === count ? root.rows : get(dir.at("turns", turn), 8);
    const first = boundary(start), last = boundary(end);
    const messages: unknown[] = [], rows: TurnRange["rows"] = [], schedules: ScheduleRunRecord[] = [];
    const ids = new Set<string>();
    const linked = new Map<number, TurnRange["dependencies"][number]>();
    check(first <= last && last <= root.rows && last - first <= 65536, "resource");
    let left = root.sources[0]?.size ?? 0, right = 0;
    const records = [...dir.range("rows", first, last - 1)];
    for (const b of records) {
      reader.charge(b);
      if (!(b.readUInt32LE(64) & (ROW_FLAGS.journal | ROW_FLAGS.checkpoint))) {
        left = Math.min(left, get(b, 8));
        right = Math.max(right, get(b, 16));
      }
    }
    if (right > left && right - left <= 1024 * 1024) reader.span(left, right);
    for (const b of records) {
      const ordinal = get(b, 0), turn = get(b, 32);
      check(ordinal === first + messages.length && turn >= start && turn < end);
      const message = reader.message(b);
      for (const id of toolIds(message)) ids.add(id);
      messages.push(message);
      const group = get(b, 48);
      rows.push({ ordinal, turn, group: group ? group - 1 : undefined, order: get(b, 56), flags: b.readUInt32LE(64) });
    }
    check(messages.length === last - first);
    for (const id of ids) {
      for (const link of reader.postings(id)) {
        if (link.ordinal < first || link.ordinal >= last) {
          reader.charge(dir.at("rows", link.ordinal));
          linked.set(link.ordinal, link);
        }
      }
    }
    for (const s of dir.range("schedules", first, end === count ? last : last - 1)) {
      const row = JSON.parse(reader.span(get(s, 16), get(s, 24)));
      const valid = isScheduleRunRecord(row) && storedSchedule(row);
      check(valid && valid.recordedAt === s.readDoubleLE(32));
      schedules.push(valid);
    }
    return { start, end, before: this.issue(start, first, "before"), after: this.issue(end, last, "after"),
      messages, rows, schedules, dependencies: [...linked.values()].sort((a, b) => a.ordinal - b.ordinal),
      eof: start === end, sourceBytes: reader.sourceBytes, indexBytes: dir.bytes };
  }
}
