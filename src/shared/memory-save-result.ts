// The live memory notice the host renderer shows for a save, update, delete or refusal, and the undo answer.
import { isRecord } from "./is-record.js";

/** Why a save did not happen, as the notice groups it: a secret, an instruction or outside input, or a failure. */
export type MemorySaveSkipReason =
  | "sensitive-input"
  | "reviewer-skip"
  | "credential"
  | "authorization-key"
  | "unsafe-text"
  | "external-context"
  | "reviewer-unavailable"
  | "invalid-review"
  | "shutdown"
  | "write-failed"
  | "input-too-large"
  /** The memory manager found the memory already stored; nothing was written. */
  | "already-stored";

export type MemorySaveNoticeResult =
  | {
    status: "saved";
    op: "created" | "updated" | "deleted";
    entry: { id: string; filename: string; title: string; scope: "project" | "global" };
    /** Present whenever the change can be undone. Undo also restores the memories this save retired. */
    undoToken?: string;
    /** Memories the memory manager retired with this save (merged into it or superseded by it); restorable from the memory panel. */
    retired?: Array<{ id: string; title: string }>;
    /** The selected memory management model was unavailable, so this memory was saved as is, without dedup or retirement. */
    managerUnavailable?: true;
  }
  | { status: "skipped"; reason: MemorySaveSkipReason };

/** The renderer event `memory.saveResult`. `anchorMessageId` is the user row the notice sits under. */
export interface MemorySaveResultEvent {
  sessionId: string;
  anchorMessageId?: string;
  result: MemorySaveNoticeResult;
}

export type MemoryUndoResult =
  | { ok: true; undone: "created" | "updated" | "deleted"; title: string }
  /** A change idle maintenance made; the memory screen names it itself. */
  | { ok: true; undone: "idle-work" }
  | { ok: false; error: "not-found" | "changed" };

/** One save retires at most this many memories in a notice; the write decision names at most the five related memories it saw. */
const MAX_NOTICE_RETIRED = 5;

const SKIP_REASONS = new Set<MemorySaveSkipReason>([
  "sensitive-input", "reviewer-skip", "credential", "authorization-key", "unsafe-text", "external-context",
  "reviewer-unavailable", "invalid-review", "shutdown", "write-failed", "input-too-large", "already-stored",
]);

/** The preload passes on only an event of this exact shape. */
export function isMemorySaveResultEvent(value: unknown): value is MemorySaveResultEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  if (typeof event.sessionId !== "string") return false;
  if (event.anchorMessageId !== undefined && typeof event.anchorMessageId !== "string") return false;
  const result = event.result as Record<string, unknown> | undefined;
  if (!result || typeof result !== "object") return false;
  if (result.status === "skipped") return SKIP_REASONS.has(result.reason as MemorySaveSkipReason);
  if (result.status !== "saved") return false;
  if (result.op !== "created" && result.op !== "updated" && result.op !== "deleted") return false;
  if (result.undoToken !== undefined && typeof result.undoToken !== "string") return false;
  if (result.managerUnavailable !== undefined && result.managerUnavailable !== true) return false;
  if (result.retired !== undefined && !(Array.isArray(result.retired) && result.retired.length <= MAX_NOTICE_RETIRED
    && result.retired.every((item: unknown) => isRecord(item) && typeof item.id === "string" && typeof item.title === "string"))) return false;
  const entry = result.entry as Record<string, unknown> | undefined;
  return !!entry && typeof entry === "object"
    && typeof entry.id === "string" && typeof entry.filename === "string" && typeof entry.title === "string"
    && (entry.scope === "project" || entry.scope === "global");
}
