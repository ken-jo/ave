import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { t } from "../i18n/index.js";
import { createLogger } from "../lib/logger.js";
import { isValidStoredRun } from "../routines/run-shape.js";
import { isRecord } from "../shared/is-record.js";
import { scheduleRunKey, type ScheduleRunRecord } from "../shared/routines-types.js";
import { scanJsonlFile } from "./session-jsonl.js";
import { orderToolResultRows, recoverInterruptedTurn, type TurnInflightRecord } from "./session-turn-journal.js";

const log = createLogger("memory");

export interface SessionVisitor {
  onMessage(message: unknown, index: number): void;
  onSchedule?(record: ScheduleRunRecord): void;
}

export function isScheduleRunRecord(row: unknown): row is ScheduleRunRecord {
  return isRecord(row) && row.kind === "schedule-run";
}

export function storedSchedule(row: ScheduleRunRecord): ScheduleRunRecord | null {
  if (typeof row.title !== "string" || !Number.isFinite(row.recordedAt) || !isValidStoredRun(row.run, row.run?.routineId)
    || row.id !== scheduleRunKey(row.run.routineId, row.run.firedAt)) return null;
  return { kind: row.kind, id: row.id, title: row.title, recordedAt: row.recordedAt, run: row.run };
}

export function isCompactBoundaryRecord(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const meta = isRecord(value.meta) ? value.meta : {};
  return value.role === "user" && meta.compactBoundary === true;
}

export function isRenderableUserRecord(value: unknown): value is Record<string, unknown> & {
  role: "user";
  content: unknown;
} {
  return isRecord(value) && value.role === "user" && "content" in value && !isCompactBoundaryRecord(value);
}

function checkMessage(row: unknown): asserts row is Record<string, unknown> {
  // Persisted calls need only an id for result ordering, as in the full loader.
  if (!isRecord(row) || (row.role !== "assistant" && row.role !== "user" && row.role !== "tool_result")
    || (typeof row.content !== "string" && !(row.role === "user" && Array.isArray(row.content)))
    || (row.role === "tool_result" && typeof row.toolUseId !== "string")
    || (row.role === "assistant" && row.toolCalls !== undefined && (!Array.isArray(row.toolCalls)
      || row.toolCalls.some(call => !isRecord(call) || typeof call.id !== "string")))) {
    throw new TypeError("Invalid session message or missing required field");
  }
}

// Only an unanswered tool batch or the last ordinary row can be rewritten by an orphan journal.
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const MAX_BATCH_ROWS = 65536;

interface SessionSource {
  path: string;
  sessionId: string;
  journal: TurnInflightRecord | null;
  checkpointUser?: unknown;
  deriveId(seed: string): string;
  legacyId(index: number, taken: { has(id: string): boolean }): string;
  normalizeCapture(message: unknown): unknown;
}

// A journal can add results and answers but never a user. Check before touching the snapshot.
export function hasTranscriptUser(path: string) {
  let present = false;
  scanJsonlFile(path, {
    onRecord(row) {
      if (!isScheduleRunRecord(row) && isRenderableUserRecord(row)) present = true;
    },
    onMalformedLine() {}, // The emitting pass reports corruption once.
  });
  return present;
}

export function scanCheckpointUser(path: string, sessionId: string) {
  let latest: unknown;
  scanJsonlFile(path, {
    onRecord(row) {
      // Snapshot recovery selects only the last renderable user, just like loadSession.
      if (isRenderableUserRecord(row)) latest = row;
    },
    onMalformedLine: () => log.warn({ sessionId }, "skipping malformed checkpoint snapshot line"),
  });
  return latest;
}

function visitOrdered(source: SessionSource, emit: (message: unknown) => void, visitor?: SessionVisitor) {
  const { sessionId, journal } = source;
  let checkpoint = source.checkpointUser;
  const pending: unknown[] = [];
  let batchBytes = 0;
  let toolBatch = false;
  let committed = false;
  function ordered(row: unknown) {
    if (checkpoint && !isCompactBoundaryRecord(row)) {
      emit(checkpoint);
      checkpoint = undefined;
    }
    emit(row);
  }
  function flush(final: boolean) {
    let group = pending;
    if (final && journal) {
      group = recoverInterruptedTurn(pending, committed ? { v: 1, startedAt: journal.startedAt } : journal,
        source.deriveId, { toolResultUnknown: t("be_conversationLoop.hostExitToolResultUnknown") });
    }
    // No result can move until at least two follow the same assistant.
    if (toolBatch && group.length > 2) group = orderToolResultRows(group);
    for (const row of group) ordered(row);
    pending.length = batchBytes = 0;
    toolBatch = false;
  }
  const result = scanJsonlFile(source.path, {
    onMalformedLine() {
      if (visitor) log.warn({ sessionId }, "skipping malformed session line");
    },
    onRecord(row, bytes) {
      if (isScheduleRunRecord(row)) {
        const schedule = storedSchedule(row);
        if (!schedule) throw new TypeError("Invalid schedule run transcript record");
        visitor?.onSchedule?.(schedule);
        return;
      }
      checkMessage(row);
      if (journal?.partial && isRecord(row.meta) && row.meta.messageId === journal.partial.messageId) committed = true;
      if (pending.length && !(toolBatch && row.role === "tool_result")) flush(false);
      if (row.role === "assistant" && Array.isArray(row.toolCalls)) toolBatch = true;
      if (!toolBatch && !journal) return ordered(row);
      batchBytes += bytes;
      if (batchBytes > MAX_BATCH_BYTES || pending.length >= MAX_BATCH_ROWS) {
        throw new RangeError("Session tool batch exceeds scan memory budget");
      }
      pending.push(row);
    },
  });
  flush(true);
  if (checkpoint) emit(checkpoint);
  return result;
}

// Keep only first ownership, never message bodies. Spill dense histories to an anonymous,
// auto-deleted table. Binary keys preserve even unpaired UTF-16 code units exactly.
const MAX_OWNERS = 1024 * 1024;
const MAX_ID_CHARS = 16 * 1024 * 1024;

class RowOwners {
  private readonly memory = new Map<string, number>();
  private chars = 0;
  private db?: Database.Database;
  private find?: Database.Statement<[Buffer], number>;
  private insert?: Database.Statement<[Buffer, number]>;

  get(id: string) {
    return this.find ? this.find.get(Buffer.from(id, "utf16le")) : this.memory.get(id);
  }

  has(id: string) {
    return this.get(id) !== undefined;
  }

  add(id: string, index: number) {
    this.chars += id.length;
    if (!this.db && (this.memory.size >= MAX_OWNERS || this.chars > MAX_ID_CHARS)) {
      const Database = createRequire(import.meta.url)("better-sqlite3") as typeof import("better-sqlite3");
      const db = new Database("");
      this.db = db;
      db.exec("PRAGMA cache_size = -4096; CREATE TABLE owners (id BLOB PRIMARY KEY, position INTEGER) WITHOUT ROWID; BEGIN");
      this.find = db.prepare<[Buffer], number>("SELECT position FROM owners WHERE id = ?").pluck();
      this.insert = db.prepare<[Buffer, number]>("INSERT INTO owners VALUES (?, ?)");
      for (const [key, position] of this.memory) this.insert.run(Buffer.from(key, "utf16le"), position);
      this.memory.clear();
    }
    if (this.insert) this.insert.run(Buffer.from(id, "utf16le"), index);
    else this.memory.set(id, index);
  }

  close() {
    this.db?.close();
  }
}

function messageId(row: unknown) {
  const id = isRecord(row) && isRecord(row.meta) ? row.meta.messageId : undefined;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** A unique persisted prefix cannot be displaced. Stop emitting at the first ambiguous id,
 * reserve all later owners, then replay in normalized order to stamp only the deferred suffix. */
export function scanSessionRows(source: SessionSource, visitor: SessionVisitor) {
  const owners = new RowOwners();
  let messageCount = 0;
  let emitted = 0;
  try {
    const scan = visitOrdered(source, row => {
      const index = messageCount++;
      const id = messageId(row);
      if (!id || owners.has(id)) return;
      owners.add(id, index);
      if (index === emitted) visitor.onMessage(source.normalizeCapture(row), emitted++);
    }, visitor);
    if (emitted < messageCount) {
      let next = 0;
      visitOrdered(source, row => {
        const index = next++;
        if (index < emitted) return;
        const normalized = source.normalizeCapture(row);
        const id = messageId(normalized);
        if (id && owners.get(id) === index) {
          visitor.onMessage(normalized, index);
        } else {
          if (!isRecord(normalized)) throw new TypeError("Invalid normalized session message");
          const minted = source.legacyId(index, owners);
          owners.add(minted, index);
          visitor.onMessage({ ...normalized, meta: { ...(isRecord(normalized.meta) ? normalized.meta : {}), messageId: minted } }, index);
        }
      });
      if (next !== messageCount) throw new Error("Session source changed during scan");
    }
    return { ...scan, messageCount };
  } finally {
    owners.close();
  }
}
