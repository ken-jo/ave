// Serialize mutations within this process only and append activity for report reconstruction. IPC owns change broadcasts; compute overdue on read rather
// than persisting or duplicating that projection in consumers.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, dirname, isAbsolute } from "node:path";
import { createLogger } from "../lib/logger.js";
import {
  openFeatureNamespace,
  quarantineAuthorityJson,
  readStoredJson,
} from "./storage/feature-namespace.js";
import { repeatsKey, rewriteKeepingBytes, WorkBoardWriteRefusal } from "./storage/rewrite-keeping-bytes.js";
import { createDirStorage, workBoardProposalsPath, writeWorkBoardProposals, type WorkBoardStorage } from "../work-board/storage.js";
import {
  BOARD_VERSION,
  PROPOSALS_VERSION,
  composeProposal,
  isLiveProposal,
  normalizeBoardDueDates,
  normalizeProposalInput,
  proposalId,
  proposalToWorkItemInput,
  resolveWorkItemStatus,
  type BoardFile,
  type ProposalsFile,
} from "../work-board/board-file.js";
import { appendActivity } from "../work-board/activity-log.js";
import { projectRootEquals, projectRootKey } from "../shared/project-identity.js";
import { withInProcessFileQueue } from "../lib/with-file-lock.js";
import { workBoardMoveRefusal } from "../shared/work-board-lifecycle.js";
import { ChangeSignal } from "../lib/change-signal.js";
import {
  type DeleteIntent, type DeleteMarker, REMOVAL_CLASS, type RunEnd, type RunEndCause, type RunRemovalCause, WorkflowRunStore, type WorkflowRunRetention, type WorkflowRunView,
} from "./workflow-run-store.js";
import { type BoardFacts, classifyRun, type MarkerBoard, type MarkerOp, markerOutcome, type RunClass, type RunFileFacts, type RunRowStanding } from "./run-classification.js";
import { stripBoardRunFields } from "../work-board/template-run-fields.js";
import type { RemovedRunProject } from "../work-board/workflow/stage-workspace.js";
import { readAveHomeInput } from "../shared/ave-home-trust.js";
import { isCommittedAtomicWriteError, isMissingPathError } from "../lib/atomic-file.js";
import { copyLegacyPluginBoard } from "../boot/steps/work-board-migration.js";
import { WORK_DECISION_AUTHORITY_REVOKED, WorkDecisionAuthorityError, type WorkDecisionAuthority } from "../work-board/work-decision-authority.js";
import { hasTemplateKeys, isGraphHash, isTemplateId, requireTemplate, WorkflowTemplateError } from "../work-board/template-graph.js";
import type { RemoteProvisionalStart, TemplateRunStart, WorkflowRunReadResult, WorkflowRunRecord, WorkflowRunWriteResult } from "../shared/workflow-template-types.js";
import { UUID_PATTERN } from "../shared/uuid.js";

const log = createLogger("ave");

// Re-export the shared type boundary so callers that import from work-board-store continue to work unchanged, while the renderer imports from shared/ (no Node built-ins).
export {
  type WorkItemStatusStored,
  type WorkItemRunStatus,
  type WorkItemResolved,
  type WorkItemCreateInput,
  type WorkItemUpdateInput,
  type WorkItemListFilter,
  type WorkItemListResult,
  type WorkItemCreateResult,
  type WorkItemGetResult,
  type WorkItemUpdateResult,
  type WorkItemTransitionResult,
  type WorkItemCompleteResult,
  type WorkItemReopenResult,
  type WorkItemDeleteResult,
  type WorkItemChangedEventPayload,
} from "../shared/work-board-types.js";

import {
  type WorkItem,
  type WorkItemResolved,
  type WorkItemStatusStored,
  type WorkItemPriority,
  type WorkItemRunStatus,
  type WorkItemCreateInput,
  type WorkItemCreateResult,
  type WorkItemUpdateInput,
  type WorkItemListFilter,
  type WorkItemListResult,
  type WorkItemGetResult,
  type WorkItemUpdateResult,
  type WorkItemTransitionResult,
  type WorkItemCompleteResult,
  type WorkItemReopenResult,
  type WorkItemDeleteResult,
  type WorkBoardEntryDeleteResult,
  type WorkProposal,
  type WorkProposalAcceptResult,
  type WorkProposalDismissResult,
  type WorkProposalInput,
  type WorkProposalListResult,
  type WorkPlanApproval,
  type WorkPlanApprovalStatus,
  type WorkPlanDecideRefusal,
  BRIEFING_PROPOSAL_SOURCE_ID,
  BRIEFING_PROPOSAL_SOURCE_LABEL,
  MAX_PROPOSALS,
  RUN_HISTORY_CAP,
} from "../shared/work-board-types.js";

// Max title length (defensive bound against runaway records).
const MAX_TITLE_LENGTH = 512;
// Max detail length.
const MAX_DETAIL_LENGTH = 8192;
const MAX_PROJECT_ROOT_LENGTH = 2048;
const MAX_PROJECT_NAME_LENGTH = 120;

// Resolved through the feature-namespace helper so `~/.ave/work-board/` stays the single source of truth for the board file location.
const defaultPath = (): string => join(openFeatureNamespace("work-board", undefined, { role: "ordinary" }).dir, "board.json");

const VALID_STATUSES: readonly WorkItemStatusStored[] = [
  "planned",
  "in_progress",
  "completed",
];
const VALID_PRIORITIES: readonly WorkItemPriority[] = ["high", "medium", "low"];

// Run statuses that CLOSE a run, stamping `endedAt` on its history entry.
const TERMINAL_RUN_STATUSES: ReadonlySet<WorkItemRunStatus> = new Set([
  "completed",
  "denied",
  "error",
  "cancelled",
]);
// Cap on the inline output preview stored in a run-history entry.
const RUN_OUTPUT_PREVIEW_CHARS = 280;
const VALID_RUN_STATUSES: readonly WorkItemRunStatus[] = [
  "idle",
  "planning",
  "awaiting_approval",
  "executing",
  "completed",
  "denied",
  "error",
  "cancelled",
];

const UPDATABLE_FIELDS: ReadonlySet<string> = new Set<keyof WorkItemUpdateInput>(["title", "detail", "due_at", "priority"]);

const PLAN_APPROVAL_STATUSES: readonly WorkPlanApprovalStatus[] = ["pending", "approved", "rejected", "changes_requested"];

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The hash a plan decision binds to; computed by the host from the stored plan, never taken from the renderer. */
export function planHashOf(plan: string): string {
  return sha256(plan);
}

/** What the plan was made for. A title, detail or project change after planning makes the plan stale. */
export function itemDigestOf(item: Pick<WorkItem, "title" | "detail" | "projectRoot">): string {
  return sha256(JSON.stringify([item.title, item.detail ?? "", item.projectRoot ?? ""]));
}

function isValidPlanApproval(v: unknown): v is WorkPlanApproval {
  if (!v || typeof v !== "object") return false;
  const x = v as Record<string, unknown>;
  for (const field of ["runId", "planHash", "itemDigest", "requestedAt"]) {
    if (typeof x[field] !== "string" || (x[field] as string).length === 0) return false;
  }
  if (typeof x.status !== "string" || !PLAN_APPROVAL_STATUSES.includes(x.status as WorkPlanApprovalStatus)) return false;
  if (typeof x.revision !== "number" || !Number.isInteger(x.revision) || x.revision < 0) return false;
  if (x.note !== undefined && typeof x.note !== "string") return false;
  if (x.decidedAt !== undefined && typeof x.decidedAt !== "string") return false;
  if (x.agentName !== undefined && typeof x.agentName !== "string") return false;
  return true;
}

/** The decision the user made, applied inside the board lock. */
export interface PlanDecisionInput {
  runId: string;
  planHash: string;
  status: Exclude<WorkPlanApprovalStatus, "pending">;
  note?: string;
}

export type PlanDecisionResult =
  | { status: "decided"; item: WorkItemResolved; planApproval: WorkPlanApproval }
  | { status: "refused"; reason: Exclude<WorkPlanDecideRefusal, "already_running" | "plan_settling" | "note_required" | "note_too_long" | "note_invalid"> };

/** An item whose stored plan can still be decided: awaiting approval, with a pending decision for its current run and plan. */
/** A stored plan the user can decide now: its run waits on exactly this plan. */
export function isDecidablePlan(item: WorkItem): boolean {
  const approval = item.planApproval;
  return (
    item.runStatus === "awaiting_approval" &&
    typeof item.plan === "string" &&
    typeof item.runId === "string" &&
    approval !== undefined &&
    approval.status === "pending" &&
    approval.runId === item.runId &&
    approval.planHash === planHashOf(item.plan)
  );
}

/** A plan the user sent back for changes whose run is planning again; it waits for the agent, not for the user. */
export function isReplanningPlan(item: WorkItem): boolean {
  const approval = item.planApproval;
  return (
    item.runStatus === "planning" &&
    typeof item.runId === "string" &&
    approval !== undefined &&
    approval.status === "changes_requested" &&
    approval.runId === item.runId
  );
}

interface RunResultPatch {
  runStatus: WorkItemRunStatus;
  plan?: string | null;
  output?: string | null;
  runSessionId?: string | null;
}

// null → clear the key; a string → set it; undefined → leave as-is. Keeps the CURRENT run's history entry (matched by runId) in sync, so
// the re-run history index reflects each run's final status/plan/output without a separate write path; `endedAt` is stamped on terminal status.
function withRunResult(item: WorkItem, result: RunResultPatch, iso: string): WorkItem {
  const updated: WorkItem = { ...item, runStatus: result.runStatus, runUpdatedAt: iso };
  if (result.plan === null) delete updated.plan;
  else if (result.plan !== undefined) updated.plan = result.plan;
  if (result.output === null) delete updated.output;
  else if (result.output !== undefined) updated.output = result.output;
  if (result.runSessionId === null) delete updated.runSessionId;
  else if (result.runSessionId !== undefined) updated.runSessionId = result.runSessionId;
  if (updated.runId && Array.isArray(updated.runHistory)) {
    updated.runHistory = updated.runHistory.map((h) =>
      h.runId === updated.runId
        ? {
            ...h,
            status: result.runStatus,
            ...(typeof updated.plan === "string" ? { plan: updated.plan } : {}),
            ...(typeof updated.output === "string"
              ? { outputPreview: updated.output.slice(0, RUN_OUTPUT_PREVIEW_CHARS) }
              : {}),
            ...(TERMINAL_RUN_STATUSES.has(result.runStatus) ? { endedAt: iso } : {}),
          }
        : h,
    );
  }
  return updated;
}

function isStatus(v: unknown): v is WorkItemStatusStored {
  return typeof v === "string" && VALID_STATUSES.includes(v as WorkItemStatusStored);
}
function isPriority(v: unknown): v is WorkItemPriority {
  return typeof v === "string" && VALID_PRIORITIES.includes(v as WorkItemPriority);
}
function isRunStatus(v: unknown): v is WorkItemRunStatus {
  return typeof v === "string" && VALID_RUN_STATUSES.includes(v as WorkItemRunStatus);
}

function normalizeOptionalString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

// Reject corrupted disk records before they can poison list or report reads.
function isValidRecord(r: unknown): r is WorkItem {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  if (typeof x.id !== "number" || !Number.isInteger(x.id) || x.id < 1) return false;
  if (typeof x.title !== "string" || x.title.length === 0) return false;
  if (x.detail !== undefined && typeof x.detail !== "string") return false;
  if (!isStatus(x.status)) return false;
  if (!isPriority(x.priority)) return false;
  if (x.due_at !== undefined && typeof x.due_at !== "string") return false;
  if (x.projectRoot !== undefined && typeof x.projectRoot !== "string") return false;
  if (x.projectName !== undefined && typeof x.projectName !== "string") return false;
  if (typeof x.created_at !== "string") return false;
  if (typeof x.updated_at !== "string") return false;
  if (x.completed_at !== undefined && typeof x.completed_at !== "string") return false;
  if (x.remoteProvisional !== undefined) {
    const marker = x.remoteProvisional;
    if (!isTemplateId(x.templateId) || !hasTemplateKeys(marker, ["createdAt", "mutationRevision", "workspace"])
      || marker.createdAt !== x.created_at || !isGraphHash(marker.mutationRevision)) return false;
    if (marker.workspace !== undefined && (!hasTemplateKeys(marker.workspace, ["runId", "projectRoot"])
      || typeof marker.workspace.runId !== "string" || !UUID_PATTERN.test(marker.workspace.runId)
      || typeof marker.workspace.projectRoot !== "string" || !isAbsolute(marker.workspace.projectRoot))) return false;
  }
  // Agent-orchestration run fields — all optional (absent on pre-P2 rows).
  if (x.runStatus !== undefined && !isRunStatus(x.runStatus)) return false;
  if (x.plan !== undefined && typeof x.plan !== "string") return false;
  if (x.output !== undefined && typeof x.output !== "string") return false;
  if (x.runSessionId !== undefined && typeof x.runSessionId !== "string") return false;
  if (x.runUpdatedAt !== undefined && typeof x.runUpdatedAt !== "string") return false;
  return true;
}

// Drop malformed disk rows without poisoning the whole read; content caps belong to intake rather than a second drifting definition.
function validProposals(raw: unknown): boolean {
  const file = raw as Partial<ProposalsFile> | null;
  if (file?.version !== undefined && file.version !== PROPOSALS_VERSION) throw new Error("Unsupported proposals version");
  return file?.version === PROPOSALS_VERSION && Array.isArray(file.proposals) && file.proposals.every(isValidProposal);
}

function isValidProposal(r: unknown): r is WorkProposal {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  for (const field of ["id", "kind", "key", "pluginId", "pluginLabel", "title", "summary", "state", "taskBrief", "createdAt", "updatedAt", "expiresAt"]) {
    if (typeof x[field] !== "string" || (x[field] as string).length === 0) return false;
  }
  if (!isPriority(x.priority)) return false;
  if (!Array.isArray(x.evidence) || !Array.isArray(x.blockers)) return false;
  if (x.dueAt !== undefined && typeof x.dueAt !== "string") return false;
  if (x.dismissedAt !== undefined && typeof x.dismissedAt !== "string") return false;
  if (x.acceptedItemId !== undefined && typeof x.acceptedItemId !== "number") return false;
  return true;
}

function emptyBoard(): BoardFile {
  return { version: BOARD_VERSION, nextId: 1, items: [], unreadable: [] };
}

// What the cache keeps of a board: its fields only, never what a read marked (`unread`, `unmoved`, `unchanged`).
function cacheOf({ version, nextId, unknownBelow, items, unreadable, extra }: BoardFile): BoardFile {
  return { version, nextId, ...(unknownBelow !== undefined ? { unknownBelow } : {}), items, unreadable, ...(extra !== undefined ? { extra } : {}) };
}

const BOARD_KEYS = new Set(["version", "nextId", "unknownBelow", "items"]);
const PROVISIONAL_WORKSPACES_KEY = "provisionalWorkspaces";

function provisionalWorkspaces(board: BoardFile): Map<string, RemovedRunProject> {
  const stored = board.extra?.[PROVISIONAL_WORKSPACES_KEY];
  if (stored === undefined) return new Map();
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) throw new Error("Invalid provisional workspace recovery");
  const projects = new Map<string, RemovedRunProject>();
  for (const [runId, entry] of Object.entries(stored)) {
    if (!UUID_PATTERN.test(runId) || !hasTemplateKeys(entry, ["itemId", "projectRoot"])
      || typeof entry.itemId !== "number" || !Number.isSafeInteger(entry.itemId) || entry.itemId < 1
      || typeof entry.projectRoot !== "string" || !isAbsolute(entry.projectRoot)) {
      throw new Error("Invalid provisional workspace recovery");
    }
    projects.set(runId, { itemId: entry.itemId, projectRoot: entry.projectRoot });
  }
  return projects;
}

function setProvisionalWorkspaces(board: BoardFile, projects: ReadonlyMap<string, RemovedRunProject>): void {
  if (projects.size === 0) {
    if (board.extra) delete board.extra[PROVISIONAL_WORKSPACES_KEY];
    return;
  }
  board.extra = { ...board.extra, [PROVISIONAL_WORKSPACES_KEY]: Object.fromEntries(projects) };
}

/** A board as a write read it. `unread`: the file was absent, awaited review, did not parse or had no items list, so the board started
 * empty and shows none of the rows the file may have held. `unmoved`: it did not parse or had no items list and could not be moved
 * aside, so nothing may be written over it. `unchanged`: the text writing the board back as it was read gives; a write over bytes that
 * are not that text first copies them aside. `stored`: the items list as parsed from the file, with each entry's identity. None of these
 * is written. */
type BoardRead = BoardFile & { unread?: true; unmoved?: true; unchanged?: string; stored?: { items: readonly unknown[]; shas: () => string[] | undefined } };

// Where each stored run's row stands on a readable board (see RunRowStanding).
type RowStandings = (run: { itemId: number; runId: string }) => RunRowStanding;

// heldIn over `text`, read only once an id is asked for.
function heldLater(text: string): (runId: string) => boolean {
  let held: ((runId: string) => boolean) | undefined;
  return (runId) => {
    held ??= heldIn(text);
    return held(runId);
  };
}

// `holds`: heldIn over the board file's text as it is on disk, or as the write that left `board` wrote it.
function boardStanding(board: BoardFile, holds: (runId: string) => boolean = heldLater(boardText(board))): RowStandings {
  const rows = new Map(board.items.map((item) => [item.id, item]));
  const invalidIds = new Set(rawRowIds(board.unreadable));
  const idless = [...board.items, ...board.unreadable].some((row) => rowIdOf(row) === undefined);
  return (run) => {
    const row = rows.get(run.itemId);
    if (row?.runId === run.runId) return "named";
    if (row && Array.isArray(row.runHistory) && row.runHistory.some((entry) => entry.runId === run.runId)) return "moved";
    if ((!row && (invalidIds.has(run.itemId) || idless)) || holds(run.runId)) return "unreadable";
    return row ? "unnamed" : run.itemId < (board.unknownBelow ?? 0) ? "lost" : "gone";
  };
}

// A lone backslash at the end decodes to nothing, so every decode of text holding a backslash is shorter.
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|([\s\S])|$)/g;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const ESCAPE_LEVELS = 16;
const RUN_ID_MAX = 256;

const unescaped = (text: string): string => text.includes("\\")
  ? text.replace(JSON_ESCAPE, (_, hex: string | undefined, char: string | undefined) =>
    hex !== undefined ? String.fromCharCode(Number.parseInt(hex, 16)) : char === undefined ? "" : SIMPLE_ESCAPES[char] ?? char)
  : text;

/** Whether `text` holds a run id as a whole JSON string value. The text is read as JSON tokens straight from its bytes, so a value the parse
 * does not show (under a key given twice) still counts; a key (a string followed by `:`) and text outside strings never do. A value is
 * decoded, and one that holds a quote or a backslash is read the same way again, as is text outside strings that holds a backslash, so an
 * id in a row kept as a string or spelled with escapes is found, whatever characters it has. A string left open runs to the text's end.
 * Text still decoding past 16 levels holds every id. */
function heldIn(text: string): (runId: string) => boolean {
  const ids = heldStrings(text);
  return (runId) => ids === undefined || ids.has(runId);
}

const JSON_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

// The string values heldIn compares a run id with; undefined for text still decoding past 16 levels.
function heldStrings(text: string): ReadonlySet<string> | undefined {
  const ids = new Set<string>();
  let level = [text];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > ESCAPE_LEVELS) return undefined;
    const next: string[] = [];
    const again = (piece: string): void => {
      if (piece.includes("\"") || piece.includes("\\")) next.push(piece);
    };
    for (const value of level) {
      let outside = 0;
      let at = 0;
      while (at < value.length) {
        const char = value.charCodeAt(at);
        if (char === 0x5c) { at += 2; continue; }
        if (char !== 0x22) { at += 1; continue; }
        again(unescaped(value.slice(outside, at)));
        let end = at + 1;
        while (end < value.length && value.charCodeAt(end) !== 0x22) end += value.charCodeAt(end) === 0x5c ? 2 : 1;
        const decoded = unescaped(value.slice(at + 1, end));
        at = end + 1;
        outside = at;
        let follow = at;
        while (follow < value.length && JSON_SPACE.has(value.charCodeAt(follow))) follow += 1;
        if (value.charCodeAt(follow) === 0x3a) continue;
        if (decoded.length > 0 && decoded.length <= RUN_ID_MAX) ids.add(decoded);
        again(decoded);
      }
      if (outside < value.length) again(unescaped(value.slice(outside)));
    }
    level = next;
  }
  return ids;
}

/** Whether an unreadable run record may be discarded; `work-board-run-owner-unknown` when its own start names no project that can be read. */
type DiscardVerdict = boolean | "work-board-run-owner-unknown";

function rowIdOf(row: unknown): number | undefined {
  const id = typeof row === "object" && row !== null ? (row as { id?: unknown }).id : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) && id >= 1 ? id : undefined;
}

// The id of each row object in a board file's items, valid or not.
function rawRowIds(items: readonly unknown[]): number[] {
  return items.flatMap((row) => {
    const id = rowIdOf(row);
    return id === undefined ? [] : [id];
  });
}

// The span of each element of the items list, as the board file's text holds it, whitespace between elements left out; undefined for
// text that gives a top-level key twice or whose list does not read so.
function itemSpans(text: string): string[] | undefined {
  let at = 0;
  const space = (): void => { while (at < text.length && JSON_SPACE.has(text.charCodeAt(at))) at += 1; };
  const string = (): void => {
    at += 1;
    while (at < text.length && text.charCodeAt(at) !== 0x22) at += text.charCodeAt(at) === 0x5c ? 2 : 1;
    at += 1;
  };
  const value = (): void => {
    const open = text.charCodeAt(at);
    if (open === 0x22) {
      string();
      return;
    }
    if (open !== 0x7b && open !== 0x5b) {
      while (at < text.length && !",]}".includes(text[at]) && !JSON_SPACE.has(text.charCodeAt(at))) at += 1;
      return;
    }
    let depth = 0;
    do {
      const char = text.charCodeAt(at);
      if (char === 0x22) { string(); continue; }
      if (char === 0x7b || char === 0x5b) depth += 1;
      else if (char === 0x7d || char === 0x5d) depth -= 1;
      at += 1;
    } while (depth > 0 && at < text.length);
  };
  // Past the separator before the next key or element; false at the closing bracket or the text's end.
  const next = (close: number): boolean => {
    space();
    if (text.charCodeAt(at) === close) { at += 1; return false; }
    if (text.charCodeAt(at) === 0x2c) { at += 1; space(); }
    return at < text.length;
  };
  space();
  if (text.charCodeAt(at) !== 0x7b) return undefined;
  at += 1;
  const keys = new Set<string>();
  let spans: string[] | undefined;
  while (next(0x7d)) {
    if (text.charCodeAt(at) !== 0x22) return undefined;
    const start = at;
    string();
    let key: unknown;
    try { key = JSON.parse(text.slice(start, at)); } catch { return undefined; }
    if (typeof key !== "string" || keys.has(key)) return undefined;
    keys.add(key);
    space();
    if (text.charCodeAt(at) !== 0x3a) return undefined;
    at += 1;
    space();
    if (key !== "items") { value(); continue; }
    if (text.charCodeAt(at) !== 0x5b) return undefined;
    at += 1;
    spans = [];
    while (next(0x5d)) {
      const from = at;
      value();
      spans.push(text.slice(from, at));
    }
  }
  return spans;
}

/** Each entry's identity, `entrySha` (work-board-run-ending.md, Evidence), by its index in `items`, the list parsed from `text`: the
 * sha-256 of its span. Undefined when the spans do not read off the text or are not as many as the entries. */
function entryShasOf(text: string, items: readonly unknown[]): string[] | undefined {
  const spans = itemSpans(text);
  return spans?.length === items.length ? spans.map(sha256) : undefined;
}

function later<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => {
    made ??= { value: make() };
    return made.value;
  };
}

// The board as it is on disk with where runs' rows stand on it, or undefined when the file is absent, pending review, does not parse
// or lists no items; never quarantines. Read errors throw.
async function readBoardOnDisk(filePath: string): Promise<BoardOnDisk | undefined> {
  const input = await readAveHomeInput(filePath);
  if (input.status !== "trusted") return undefined;
  const parsed = parseBoard(input.bytes);
  if (!readableBoard(parsed)) return undefined;
  const board = hydrateBoard(parsed);
  const text = input.bytes.toString("utf8");
  const holds = heldLater(text);
  return { board, holds, standing: boardStanding(board, holds), entries: later(() => shaSet(entryShasOf(text, parsed.items))) };
}

// `holds`: heldIn over the file's bytes. `entries`: the identity of each entry, undefined when they have none.
interface BoardOnDisk { board: BoardFile; holds: (runId: string) => boolean; standing: RowStandings; entries: () => ReadonlySet<string> | undefined }

const shaSet = (shas: readonly string[] | undefined): ReadonlySet<string> | undefined => shas && new Set(shas);

// What a readable board shows of a marker's delete, for markerOutcome; `entries`, the identities of its entries.
function markerBoard(onDisk: BoardOnDisk, marker: DeleteMarker): MarkerBoard {
  const facts = boardFacts(onDisk, marker);
  const sha = marker.operation?.entrySha;
  return {
    listed: facts.listed,
    held: facts.held,
    sameId: facts.listed || facts.sameIdEntry,
    entryPresent: sha === undefined ? undefined : onDisk.entries()?.has(sha),
  };
}

// Whether a marker stays held on a board a write read (see markerOutcome).
function heldOn(board: BoardRead): (marker: DeleteMarker) => boolean {
  const entries = later(() => shaSet(board.stored?.shas()));
  const holds = heldLater(boardText(board));
  const onDisk = { board, entries, holds, standing: boardStanding(board, holds) };
  return (marker) => markerOutcome(marker.operation, markerBoard(onDisk, marker)) === "held";
}

// The identity of an entry a write read, by the element parsed from the file.
function storedSha(board: BoardRead, entry: unknown): string | undefined {
  const at = board.stored?.items.indexOf(entry) ?? -1;
  return at === -1 ? undefined : board.stored?.shas()?.[at];
}
// The element parsed from the file that is the listed row `id`.
const listedEntry = (board: BoardRead, id: number): unknown =>
  board.stored?.items.find((entry) => rowIdOf(entry) === id && !board.unreadable.includes(entry));

// What the board file on disk shows of one run, for classifyRun.
function boardFacts(onDisk: BoardOnDisk, run: DeleteIntent): BoardFacts {
  return {
    standing: onDisk.standing(run),
    held: onDisk.holds(run.runId),
    listed: onDisk.board.items.some((row) => row.id === run.itemId),
    sameIdEntry: rawRowIds(onDisk.board.unreadable).includes(run.itemId),
  };
}

// The one place a run is classified: what the run file says of it, with the board file on disk.
function classOn(onDisk: BoardOnDisk, facts: RunFileFacts, run: DeleteIntent): RunClass {
  return classifyRun(facts, boardFacts(onDisk, run));
}
// A listed row with the delete's row id: a delete of that row did not land.
const listsRow = (onDisk: BoardOnDisk, intent: DeleteIntent): boolean => onDisk.board.items.some((row) => row.id === intent.itemId);

// The ends a run whose row names it may take: that row, read under the board lock, shows no delete of it landed.
const ROW_ENDS: ReadonlySet<RunEndCause> = new Set(["completed", "denied", "failed", "stopped"]);

function readableBoard(parsed: unknown): parsed is BoardFile {
  return typeof parsed === "object" && parsed !== null && Array.isArray((parsed as BoardFile).items);
}

function parseBoard(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf-8")) as unknown; } catch { return undefined; }
}

// A row the board can list as it is: it validates, carries no run field (run state lives in the run file; one written into a row was
// edited in by hand) and no plan approval that does not read. Any other row is kept as it is, as a row that does not validate: the read
// never drops a field, so no write takes a run id out of the file with it.
function listable(row: unknown): row is WorkItem {
  return isValidRecord(row) && JSON.stringify(stripBoardRunFields(row)) === JSON.stringify(row)
    && (row.planApproval === undefined || isValidPlanApproval(row.planApproval));
}

function hydrateBoard(file: BoardFile): BoardFile {
  // Listable rows that share an id are not listed, so no run is read off a twin: each is kept as a row that does not validate. A listable
  // row whose id only a row that does not validate has too is still listed.
  const rowsById = new Map<number, number>();
  for (const row of file.items) if (listable(row)) rowsById.set(row.id, (rowsById.get(row.id) ?? 0) + 1);
  const listed = (row: unknown): row is WorkItem => listable(row) && rowsById.get(row.id) === 1;
  // One-time re-anchoring of due dates stamped as midnight in a fixed zone, back when the board was KST-anchored. Idempotent by its own rule, so it runs
  // on every load and converges; nothing marks it done.
  const { items, changed } = normalizeBoardDueDates(file.items.filter(listed));
  if (changed > 0) {
    log.info(
      { event: "work-board-due-at-localized", changed, total: items.length },
      "[work-board-store] re-anchored due dates stamped as midnight in another zone",
    );
  }
  // Above every row id in the file, valid or not.
  const maxId = rawRowIds(file.items).reduce((m, id) => Math.max(m, id), 0);
  const nextId =
    typeof file.nextId === "number" && Number.isSafeInteger(file.nextId) && file.nextId > maxId
      ? file.nextId
      : maxId + 1;
  // One that is not a row id reads as the largest safe integer: no row the board does not list is read as gone, whatever its id.
  const unknownBelow = file.unknownBelow === undefined ? undefined
    : Number.isSafeInteger(file.unknownBelow) && file.unknownBelow >= 1 ? file.unknownBelow : Number.MAX_SAFE_INTEGER;
  const extra = Object.entries(file).filter(([key]) => !BOARD_KEYS.has(key));
  const board = {
    version: BOARD_VERSION, nextId, ...(unknownBelow !== undefined ? { unknownBelow } : {}), items,
    unreadable: file.items.filter((row) => !listed(row)),
    ...(extra.length > 0 ? { extra: Object.fromEntries(extra) } : {}),
  };
  return board;
}

/** Throws when writing `next` over the board file's bytes `prior` would take out of it the id of a run the run file holds that is not
 * settled (`runs.held`; see {@link heldIn}). Only the user's delete of the row naming such a run takes its id out (`change.deleted`),
 * only with its delete intent stored (`runs.intents`), and never over bytes still decoding past 16 levels; nothing the write removes
 * releases an id. While the run file cannot be read (`runs` undefined), any string value could be a run's id: only bytes exactly as the
 * board was read (`unchanged`) are written over, by a write that takes no string value out of them, the engine's included, and never by
 * one that removes an entry or the user's text (`change.drops`). The next write after the file reads again is judged as usual. */
function assertKeepsRunIds(prior: Buffer | undefined, next: string, runs: Awaited<ReturnType<WorkflowRunStore["heldRuns"]>>, unchanged: string | undefined, change: BoardChange): void {
  if (prior === undefined) return;
  if (runs === undefined) {
    if (change.drops || unchanged === undefined || !prior.equals(Buffer.from(unchanged, "utf8")) || takesOutAString(prior.toString("utf8"), next)) {
      throw new WorkBoardWriteRefusal("work-board-runs-unreadable");
    }
    return;
  }
  const before = heldStrings(prior.toString("utf8"));
  const after = heldIn(next);
  const { deleted } = change;
  const freed = before !== undefined && deleted && runs.intents.some((intent) => intent.itemId === deleted.itemId && intent.runId === deleted.runId) ? deleted.runId : undefined;
  for (const runId of runs.held) {
    if (runId !== freed && (before === undefined || before.has(runId)) && !after(runId)) throw new WorkBoardWriteRefusal("work-board-run-id-held");
  }
}

// Whether `next` lacks a string value `prior` holds. Text past the escape cap holds every value, so over it only text past the cap too
// takes none out.
function takesOutAString(prior: string, next: string): boolean {
  const before = heldStrings(prior);
  if (before === undefined) return heldStrings(next) !== undefined;
  const after = heldIn(next);
  return [...before].some((value) => !after(value));
}

// What a board write does beyond what the engine writes: `deleted`, the user's delete of the row naming a run; `drops`, it removes an entry
// or rewrites the user's text, so any id could leave with it.
interface BoardChange { deleted?: DeleteIntent; drops?: true; provisionalRetraction?: true; selectsRun?: true }

// The board file's text, as every board write writes it.
function boardText(board: BoardFile): string {
  return `${JSON.stringify(fileOf(board), null, 2)}\n`;
}

// The board as its file holds it: its top-level keys, then the valid rows, then the rows that do not validate.
function fileOf({ version, nextId, unknownBelow, items, unreadable, extra }: BoardFile): BoardFile {
  return { version, nextId, ...(unknownBelow !== undefined ? { unknownBelow } : {}), ...extra, items: [...items, ...unreadable] } as unknown as BoardFile;
}

// Deep clone a WorkItem so callers cannot mutate shared cache refs.
function cloneItem(it: WorkItem): WorkItem {
  return { ...it, ...(it.remoteProvisional === undefined ? {} : { remoteProvisional: structuredClone(it.remoteProvisional) }) };
}

function mutationRevision(item: WorkItem): string {
  return sha256(JSON.stringify(item));
}

// A template row names its run by runId alone. The run file decides whether that run can be read and whether it belongs to this row;
// while the file awaits review no template run can be vouched for. Ordinary rows and unstarted template rows have no run in that file and
// are never marked.
// What a settled run keeps once its row names a newer run: how it ended and each stage's status, times, result hash.
function runSummary(run: WorkflowRunRecord): WorkflowRunRecord {
  const { runId, itemId, pin, runStartedBy, startedAt, settled } = run;
  const stageRuns = run.stageRuns.map(({ stageId, attempt, status, startedAt, endedAt, resultHash }) =>
    ({ stageId, attempt, status, ...(startedAt === undefined ? {} : { startedAt }), ...(endedAt === undefined ? {} : { endedAt }), ...(resultHash === undefined ? {} : { resultHash }) }));
  return { runId, itemId, pin, runStartedBy, startedAt, stageRuns, ...(settled === undefined ? {} : { settled }) };
}

const namesTemplateRun = (item: WorkItem): boolean => item.templateId !== undefined && item.runId !== undefined;
const RUN_IN_FLIGHT: ReadonlySet<string> = new Set(["planning", "awaiting_approval", "executing"]);
// A start writes the run's record before its row names it, so a row in flight naming a run the file positively does not hold is never
// one a process runs: a record pruned or discarded and the row put back by hand, or a hand edit.
const runRecordMissing = (item: WorkItem, runs: WorkflowRunView): boolean =>
  namesTemplateRun(item) && RUN_IN_FLIGHT.has(item.runStatus ?? "idle") && item.runId !== undefined && runs.missing?.(item.runId) === true;
function templateRunError(item: WorkItem, runs: WorkflowRunView): WorkItemResolved["templateRunError"] {
  if (!namesTemplateRun(item) || item.runId === undefined) return undefined;
  const result = runs.get(item.runId);
  if (result.status === "pending-review") return "template-runs-pending-review";
  if (result.status === "not-found") return runRecordMissing(item, runs) ? "template-run-not-found" : undefined;
  return result.status === "invalid" || (result.status === "found" && result.run.itemId !== item.id) ? "invalid-template-run" : undefined;
}

// An in-flight run no process holds ends error and its open history entry closes: neither a crash nor a missing record is a user stop.
function endedInterrupted(it: WorkItem, iso: string): WorkItem {
  const updated: WorkItem = { ...it, runStatus: "error", runUpdatedAt: iso };
  if (it.runId && Array.isArray(it.runHistory)) {
    updated.runHistory = it.runHistory.map((h) =>
      h.runId === it.runId && h.endedAt === undefined ? { ...h, status: "error" as WorkItemRunStatus, endedAt: iso } : h,
    );
  }
  return updated;
}

// A pending plan also carries whether the item changed since the plan was made; main judges it once, here, for every reader. A row whose
// run has no record is shown ended, never in flight, until the user clears it; its revision is the stored row's.
function decorate(item: WorkItem, nowMs: number, runError?: WorkItemResolved["templateRunError"]): WorkItemResolved & { mutationRevision: string } {
  const approval = item.planApproval;
  return {
    ...item,
    ...(runError === "template-run-not-found" ? { runStatus: "error" as const } : {}),
    mutationRevision: mutationRevision(item),
    ...(runError ? { templateRunError: runError } : {}),
    status_resolved: resolveWorkItemStatus(item, nowMs),
    ...(approval?.status === "pending" ? { planStale: approval.itemDigest !== itemDigestOf(item) } : {}),
  };
}

// Transient run phases share run-planned; terminal activity verbs record outcomes.
function runStatusActivityKind(
  runStatus: WorkItemRunStatus,
): "run-planned" | "run-executed" | "run-denied" | "run-failed" | "run-cancelled" {
  switch (runStatus) {
    case "idle":
    case "planning":
    case "awaiting_approval":
    case "executing":
      return "run-planned";
    case "completed":
      return "run-executed";
    case "denied":
      return "run-denied";
    case "error":
      return "run-failed";
    case "cancelled":
      return "run-cancelled";
    default: {
      const unhandled: never = runStatus;
      throw new Error(`unhandled work-board run status: ${String(unhandled)}`);
    }
  }
}

/** The reason a run's effect authority carries once revoked (see WorkBoardStore.runAuthority). */
class WorkflowRunRevoked extends Error {
  constructor() {
    super("the run was stopped or its row was removed");
    this.name = "WorkflowRunRevoked";
  }
}

export class WorkBoardStore {
  // Fires after every proposals.json write, including briefing, accept and dismiss.
  readonly proposalsChanged = new ChangeSignal((err) => log.warn("[work-board-proposals] change listener threw: %s", (err as Error).message));
  // Fires after every board.json write (items, runs and plan approvals), whichever path made it (IPC, engine, model tools, reconcile).
  readonly boardChanged = new ChangeSignal((err) => log.warn("[work-board] change listener threw: %s", (err as Error).message));
  // Fires as a listed row the user deleted is written gone, before boardChanged, with the run that row named, and after a failed write of
  // such a delete that leaves its intent stored. Only a cue to read the delete intents again: no run ends by it (see runClasses).
  readonly rowDeleted = new ChangeSignal<{ itemId: number; runId: string }>((err) => log.warn("[work-board] delete listener threw: %s", (err as Error).message));
  // A confirmed failed delete left its entry on disk. Stop its run even if that entry is an unreadable card.
  readonly revokedRowKept = new ChangeSignal<{ itemId: number; runId: string }>((err) => log.warn("[work-board] revoked-run listener threw: %s", (err as Error).message));
  private cache: BoardFile = emptyBoard();
  // Each run's effect authority by `itemId#runId` (see runAuthority). Kept for the process: a revoked one must stay revoked after the run settles.
  private readonly authorities = new Map<string, AbortController>();
  private readonly settledOutputAuthorities = new Map<string, AbortController>();
  private loaded = false;
  // No legacy board copy is left started and not done; it never is again.
  private legacyCopySettled = false;
  // The board file as last read holds a key twice: every write of it is refused until it is fixed by hand.
  private repeatedKey = false;
  // An unreadable episode: a write was refused because the run file could not be read, and no recovery has run since (see recoverRuns).
  private runsUnreadable = false;
  private recovering: Promise<void> | null = null;
  private readonly filePath: string;
  // Activity-log storage rooted in the same directory as `board.json`.
  private readonly activity: WorkBoardStorage;
  private readonly now: () => number;
  private readonly activeProvisionalStarts = new Set<number>();

  /** Template-run state, keyed by runId, in the covered run file beside `board.json`. */
  readonly runs: WorkflowRunStore;
  /** Told that a row left the board, once that write is on disk and the run file was pruned for it: what a run without a record kept
   * for that row goes then. */
  onItemRemoved: (() => void) | undefined;

  /**
   * @param filePath absolute path to `board.json`. Defaults to the
   *   `~/.ave/work-board/board.json` namespace path; tests inject a temp path.
   * @param now injectable clock for deterministic overdue/timestamp tests.
   * @param runs the run store; defaults to `workflow-runs.json` beside the board file.
   */
  constructor(filePath: string = defaultPath(), now: () => number = () => Date.now(), runs: WorkflowRunStore = new WorkflowRunStore(join(dirname(filePath), "workflow-runs.json"))) {
    this.filePath = filePath;
    this.runs = runs;
    this.activity = createDirStorage(dirname(filePath));
    this.now = now;
  }

  // The one board write: the cache takes the board only after it is on disk, then listeners hear about it. A board read as unread is
  // written only by a create, which first marks the ids it cannot show. Bytes on disk that are not the text the board was read as
  // (`unchanged`) are copied aside first; with no such text, any bytes there are. The write is refused over bytes that hold a key twice,
  // and when it would take out of the board file the id of a run that is not settled, unless it is the user's delete of that run's row
  // (`deleted`) with its intent stored; one that removes an entry or the user's text (`drops`) is refused while the run file cannot be
  // read (see assertKeepsRunIds).
  private async commit(board: BoardRead, change: BoardChange = {}, canCommit?: () => boolean, didCommit?: () => void): Promise<void> {
    if (!change.deleted) return this.write(board, change, canCommit, didCommit);
    const { itemId, runId } = change.deleted;
    // A delete takes the run's authority as it is decided, before anything is written: the row may be gone on disk before this write
    // returns, and no effect may start in between. A delete that fails with the row still standing leaves the run revoked, as Stop does.
    this.revokeRun(itemId, runId);
    this.authorityOf(itemId, runId, this.settledOutputAuthorities).abort(new WorkflowRunRevoked());
    await this.write(board, change, canCommit, didCommit);
  }

  private async write(board: BoardRead, change: BoardChange, canCommit?: () => boolean, didCommit?: () => void): Promise<void> {
    if (board.unread) throw new WorkBoardWriteRefusal("work-board-unread");
    if (await this.legacyCopyHolds(false)) throw new WorkBoardWriteRefusal("work-board-legacy-copy-unfinished");
    const file = cacheOf(board);
    const text = boardText(file);
    const runs = await this.runs.heldRuns();
    let pendingReceipt = didCommit;
    const deliverReceipt = () => {
      const receipt = pendingReceipt;
      pendingReceipt = undefined;
      receipt?.();
    };
    try {
      const committed = await rewriteKeepingBytes(this.filePath, text, {
        tag: "invalid-rows",
        role: canCommit || didCommit || change.selectsRun ? "authority" : undefined,
        canCommit,
        didCommit: didCommit && deliverReceipt,
        unchanged: board.unchanged,
        check: (prior) => {
          if (prior !== undefined && repeatsKey(prior.toString("utf8"))) {
            this.repeatedKey = true;
            throw new WorkBoardWriteRefusal("work-board-duplicate-key", this.filePath);
          }
          assertKeepsRunIds(prior, text, runs, board.unchanged, change);
        },
      });
      if (!committed) throw new WorkDecisionAuthorityError();
    } catch (error) {
      if ((didCommit || change.provisionalRetraction) && isCommittedAtomicWriteError(error)) {
        // The rename decides acceptance or retraction. The guarded writer normally delivers its receipt in the same turn.
        deliverReceipt();
        log.warn("Provisional board change committed with a directory sync failure: %s", error.message);
      } else {
        if (error instanceof WorkBoardWriteRefusal && error.code === "work-board-runs-unreadable") this.runsUnreadable = true;
        if (!(error instanceof WorkBoardWriteRefusal || error instanceof WorkDecisionAuthorityError)) await this.landedAnyway(file, text, change);
        throw error;
      }
    }
    this.repeatedKey = false;
    this.cache = file;
    if (change.deleted) {
      this.revokeRun(change.deleted.itemId, change.deleted.runId);
      this.rowDeleted.emit(change.deleted);
    }
    this.boardChanged.emit();
  }

  // A board write that failed may still have replaced the file (a failed directory sync after the rename). While the file on disk is the
  // text it wrote, the cache takes that board and listeners hear of it as after any write; the failure is still reported.
  private async landedAnyway(file: BoardFile, text: string, change: BoardChange): Promise<void> {
    const input = await readAveHomeInput(this.filePath).catch(() => undefined);
    if (input?.status !== "trusted" || !input.bytes.equals(Buffer.from(text, "utf8"))) return;
    this.repeatedKey = false;
    this.cache = file;
    // A delete that landed takes the run's authority with the board that shows the row gone.
    if (change.deleted) this.revokeRun(change.deleted.itemId, change.deleted.runId);
    this.boardChanged.emit();
  }

  // Only the run record says a run is over (`settled`); a record without it stays whole, whatever its row shows. A settled run stays
  // whole while its row names it, does not validate or is lost, shrinks to its summary while it is only in the row's run history, and goes once
  // its row is gone or no longer holds it.
  private retention(standing: RowStandings): WorkflowRunRetention {
    return (run) => {
      if (run.settled === undefined) return run;
      const row = standing(run);
      if (row === "named" || row === "unreadable" || row === "lost") return run;
      return row === "moved" ? runSummary(run) : null;
    };
  }

  /** For the engine, at boot and live: where each stored run's row stands on the board file on disk. Undefined while the file is absent,
   * awaits review, does not parse or lists no items: such a board shows nothing. */
  async runRowsOnDisk(): Promise<RowStandings | undefined> {
    return (await readBoardOnDisk(this.filePath))?.standing;
  }

  /** Cancellation can arrive before a delete publishes its board write. Check after that write has released the board. */
  async runRowStillNamed(run: { itemId: number; runId: string }): Promise<boolean> {
    return withInProcessFileQueue(this.filePath, async () => (await this.runRowsOnDisk())?.(run) === "named");
  }

  /** Which runs the board holds nothing of: no record in the run file and no row of their item on the board file on disk. Undefined
   * while either shows nothing. It decides what a run keeps on disk for its item's lifetime, never how a run ends. */
  async runsWithoutItem(): Promise<((run: { runId: string; itemId: number }) => boolean) | undefined> {
    const [runs, onDisk] = await Promise.all([this.runs.view(), readBoardOnDisk(this.filePath)]);
    if (onDisk === undefined || runs.missing === undefined) return undefined;
    return run => runs.missing?.(run.runId) === true && onDisk.standing(run) === "gone";
  }

  // The listener's failure is its own: the row's removal is already stored.
  private itemRemoved(): void {
    try { this.onItemRemoved?.(); }
    catch (error) { log.warn("[work-board] a removed row was not announced: %s", (error as Error).message); }
  }

  // Each delete whose outcome is unknown, resolved from the board file on disk under the board lock by its operation (markerOutcome). A
  // board that shows nothing resolves none.
  private async resolveUnknownDeletes(): Promise<void> {
    if (!(await this.runs.hasUnknown())) return;
    await withInProcessFileQueue(this.filePath, async () => {
      const onDisk = await readBoardOnDisk(this.filePath).catch(() => undefined);
      if (!onDisk) return;
      const withdrawn = await this.runs.resolveUnknown(marker => markerOutcome(marker.operation, markerBoard(onDisk, marker)));
      for (const intent of withdrawn) {
        const key = `${intent.itemId}#${intent.runId}`;
        // A marker restored at startup carries no in-process revocation.
        if (this.authorities.get(key)?.signal.aborted
          && (onDisk.standing(intent) === "named" || intent.operation?.op === "card")) {
          this.finishKeptDelete(intent);
        }
      }
    });
  }

  // Unknown deletes are decided first, then the board file on disk and one read of the run file: a delete stores its intent before its
  // board write, so a row this board shows gone was deleted with its intent already there. Never under the board lock.
  private async classified(snapshot?: BoardOnDisk): Promise<{ intents: DeleteIntent[]; classOf: (run: DeleteIntent) => RunClass } | "template-runs-pending-review" | "template-runs-board-unread"> {
    if (!snapshot) await this.resolveUnknownDeletes();
    const onDisk = snapshot ?? await readBoardOnDisk(this.filePath);
    const facts = await this.runs.runFacts();
    if (!facts) return "template-runs-pending-review";
    if (!onDisk) return "template-runs-board-unread";
    return { intents: facts.intents, classOf: (run) => classOn(onDisk, facts.of(run), run) };
  }

  /** For the engine, at boot and live: the class of each unsettled run (see classifyRun), the one rule every consumer reads. The refusal
   * code while the run file awaits review or the board file on disk shows nothing. */
  async runClasses(snapshot?: BoardOnDisk): Promise<((run: DeleteIntent) => RunClass) | "template-runs-pending-review" | "template-runs-board-unread"> {
    const read = await this.classified(snapshot);
    return typeof read === "string" ? read : read.classOf;
  }

  /** For the engine: the run file's open delete intents split by class: `due`, each run to end as its row removed (`due-delete`);
   * `waiting`, the rest. The refusal code while the run file awaits review or the board file on disk shows nothing. */
  async deleteIntentsOnDisk(): Promise<{ due: DeleteIntent[]; waiting: DeleteIntent[] } | "template-runs-pending-review" | "template-runs-board-unread"> {
    const read = await this.classified();
    if (typeof read === "string") return read;
    const due = read.intents.filter((intent) => read.classOf(intent) === "due-delete");
    return { due, waiting: read.intents.filter((intent) => !due.includes(intent)) };
  }

  /** The `due` runs of {@link deleteIntentsOnDisk}. */
  async deletedRuns(): Promise<DeleteIntent[] | "template-runs-pending-review" | "template-runs-board-unread"> {
    const split = await this.deleteIntentsOnDisk();
    return typeof split === "string" ? split : split.due;
  }

  // What a write starts from. A file that does not parse or is not a board with an items list is moved aside as damaged JSON is, and one
  // that cannot be moved is marked so no write goes over it. It and a file that is absent or awaits review start empty. Invalid rows are
  // set aside and nextId is repaired above every row id in the file.
  private async readBoard(): Promise<BoardRead> {
    const input = await readAveHomeInput(this.filePath);
    if (input.status !== "trusted") return { ...emptyBoard(), unread: true };
    const parsed = parseBoard(input.bytes);
    if (readableBoard(parsed)) {
      const text = input.bytes.toString("utf8");
      this.repeatedKey = repeatsKey(text);
      const board = hydrateBoard(parsed);
      return { ...board, unchanged: boardText(board), stored: { items: parsed.items, shas: later(() => entryShasOf(text, parsed.items)) } };
    }
    const quarantined = await quarantineAuthorityJson(this.filePath);
    return { ...emptyBoard(), unread: true, ...(quarantined ? {} : { unmoved: true }) };
  }

  // A failed row write may still have replaced the board (a failed directory sync after the rename). While the board on disk shows the
  // row naming the run (`named`), shows nothing, or holds a row with that id that does not validate, the record stays as it is. Any other
  // readable board shows the start never landed: the run ends error and no row shows it. A delete intent for it says the row did land and
  // was deleted: nothing is written (`cause-refused`), and the run ends by its class.
  private async settleUnstarted(id: number, runId: string): Promise<WorkflowRunWriteResult | { status: "board-unread" | "named" | "cause-refused" }> {
    const onDisk = await readBoardOnDisk(this.filePath);
    const row = onDisk?.standing({ itemId: id, runId });
    if (!onDisk || row === "unreadable") return { status: "board-unread" };
    if (row === "named") {
      this.cache = cacheOf(onDisk.board);
      this.boardChanged.emit();
      return { status: "named" };
    }
    const at = new Date(this.now()).toISOString();
    const settledRun = await this.runs.settleRun(runId, (run) => {
      requireTemplate(run.itemId === id, "invalid-template-run");
      return { run, ends: "unstarted", at };
    }, (cause, facts) => cause === "unstarted" && facts.readable && !facts.intent && !facts.unknown);
    if (settledRun.status === "stored") await this.pruneAfterWrite(this.retention(onDisk.standing));
    return settledRun;
  }

  /** For the engine: end a run whose start failed before its row write was known to land, by the rule above. Never for a run that started. */
  async settleUnstartedRun(id: number, runId: string): Promise<WorkflowRunWriteResult | { status: "board-unread" | "named" | "cause-refused" }> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, () => this.settleUnstarted(id, runId));
  }

  // A legacy board copy left started and not done (a failed write at boot) holds every board write: a create (`whole`) first makes it
  // whole, and a board on disk holding its bytes is marked done before anything is written over it. True while either fails: nothing
  // is written then. A board that is not its bytes is the host's, and with no board and nothing left to copy writes go on.
  private async legacyCopyHolds(whole: boolean): Promise<boolean> {
    if (this.legacyCopySettled) return false;
    let pending = await this.runs.pendingLegacyBoardCopy().catch(() => undefined);
    if (pending && whole) {
      const made = await copyLegacyPluginBoard(this.filePath, this.runs).catch((error: Error) => {
        log.warn("[work-board-store] the legacy board copy was not made: %s", error.message);
        return undefined;
      });
      if (made !== false) {
        await this.readBoard().then((board) => { this.cache = cacheOf(board); this.boardChanged.emit(); }, () => undefined);
      }
      if (made === undefined) return true;
      pending = await this.runs.pendingLegacyBoardCopy().catch(() => undefined);
    }
    if (pending === null) this.legacyCopySettled = true;
    if (!pending) return false;
    let onDisk: Buffer;
    try { onDisk = await readFile(this.filePath); }
    catch (error) { return !isMissingPathError(error); }
    if (createHash("sha256").update(onDisk).digest("hex") !== pending.board) return false;
    const done = await this.runs.finishLegacyBoardCopy(pending.board).catch(() => false);
    if (done) this.legacyCopySettled = true;
    return !done;
  }

  // Cleanup after a board write never fails that write: whatever it leaves behind goes with the next prune. The engine's
  // pruneSettledRuns does not go through here, so its failures reach the engine.
  private async pruneAfterWrite(retain: WorkflowRunRetention): Promise<void> {
    try { await this.runs.prune(retain); }
    catch (error) { log.warn("[work-board-store] run records were not pruned: %s", (error as Error).message); }
  }

  /** For the engine: remove every settled run no row lists and shrink the ones only a run history lists, judged by the board file on
   * disk; one that shows nothing prunes nothing. Call it after settling a run whose row is gone or no longer names it. A run file that
   * cannot be read rejects; one pending review or past the read limit is left as it is. First, once no run that is not over may be on a
   * row below the board's `unknownBelow`, the mark is dropped, so the runs it kept as lost are pruned as any other; a mark that cannot be
   * dropped now stays. */
  async pruneSettledRuns(): Promise<void> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const below = (await readBoardOnDisk(this.filePath))?.board.unknownBelow;
      if (below !== undefined) await this.dropUnknownBelow(below).catch((error: Error) => log.warn("[work-board-store] unknownBelow was not dropped: %s", error.message));
      const onDisk = await readBoardOnDisk(this.filePath);
      if (onDisk) await this.runs.prune(this.retention(onDisk.standing));
    });
  }

  private async dropUnknownBelow(below: number): Promise<void> {
    if (await this.runs.openRunBelow(below)) return;
    const board = await this.readBoard();
    // Only the mark judged above is dropped: one changed since (a later create's) may stand over a run that is not over.
    if (board.unread || board.unknownBelow !== below) return;
    delete board.unknownBelow;
    await this.commit(board);
  }

  async load(): Promise<void> {
    const beforeRead = this.cache;
    const board = await this.readBoard();
    if (this.cache === beforeRead) this.cache = cacheOf(board);
    this.loaded = true;
    // The run file's row-id floor starts from the first board read: every id it shows. One that cannot take it now gets it with the next new row.
    try { await this.runs.raiseRowIdFloor(this.cache.nextId - 1); }
    catch (error) { log.warn("[work-board-store] the row-id floor was not raised: %s", (error as Error).message); }
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  /** One current board read shared by adoption's rows and classification, after resolving delete markers. */
  async runBoardSnapshot(): Promise<(BoardOnDisk & { provisionalWorkspaces: ReadonlyMap<string, RemovedRunProject> }) | undefined> {
    await this.ensureLoaded();
    await this.resolveUnknownDeletes();
    const beforeRead = this.cache;
    const snapshot = await readBoardOnDisk(this.filePath);
    if (!snapshot) return undefined;
    // A read begun before a commit must not restore the row that commit removed.
    if (this.cache === beforeRead) this.cache = snapshot.board;
    return { ...snapshot, provisionalWorkspaces: provisionalWorkspaces(snapshot.board) };
  }

  async finishProvisionalWorkspaceRecovery(runIds: readonly string[]): Promise<void> {
    await withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const projects = provisionalWorkspaces(board);
      const count = projects.size;
      for (const runId of runIds) projects.delete(runId);
      if (projects.size === count) return;
      setProvisionalWorkspaces(board, projects);
      await this.commit(board);
    });
  }

  /** Work Approvals reads the current rows without loading, quarantining or repairing the board. */
  async readApprovalItems(): Promise<WorkItemResolved[] | undefined> {
    const input = await readAveHomeInput(this.filePath);
    if (input.status === "absent") return [];
    if (input.status !== "trusted" || repeatsKey(input.bytes.toString("utf8"))) return undefined;
    const parsed = parseBoard(input.bytes);
    if (!readableBoard(parsed)) return undefined;
    const now = this.now();
    return hydrateBoard(parsed).items.filter(item => item.remoteProvisional === undefined).map(item => decorate(cloneItem(item), now));
  }

  // List items, newest-id first, with `status_resolved` computed + filter applied.
  async list(filter: WorkItemListFilter = {}, snapshot?: BoardOnDisk): Promise<WorkItemListResult> {
    if (!snapshot) await this.ensureLoaded();
    // The rows first, then the run file, read on every call: a run starts by writing its record before its row, so a row read here
    // never names a run started after the run file was read.
    const cache = snapshot?.board ?? this.cache;
    const runs = await this.runs.view().catch((error: unknown): WorkflowRunView => {
      if (error instanceof WorkflowTemplateError || error instanceof WorkBoardWriteRefusal) throw error;
      log.warn("[work-board-store] run file could not be listed: %s", (error as Error).message);
      this.runsUnreadable = true;
      return { pendingReview: true, get: () => ({ status: "pending-review" }) };
    });
    if (filter.limit !== undefined && (!Number.isFinite(filter.limit) || filter.limit < 0)) {
      return { status: "invalid", reason: "limit must be a non-negative number" };
    }
    const projectRoot = normalizeOptionalString(filter.projectRoot, MAX_PROJECT_ROOT_LENGTH);
    const nowMs = this.now();
    let rows = cache.items
      .filter(item => item.remoteProvisional === undefined)
      .map((item) => decorate(cloneItem(item), nowMs, templateRunError(item, runs)))
      .sort((a, b) => b.id - a.id);
    if (projectRoot) {
      rows = rows.filter((r) => projectRootEquals(r.projectRoot, projectRoot) || (filter.includeUnscoped === true && !r.projectRoot));
    }
    if (filter.status) {
      rows = rows.filter((r) => r.status_resolved === filter.status);
    }
    if (filter.priority) {
      rows = rows.filter((r) => r.priority === filter.priority);
    }
    if (filter.due_before) {
      const cutoff = Date.parse(filter.due_before);
      if (Number.isNaN(cutoff)) {
        return { status: "invalid", reason: "due_before is not a valid ISO timestamp" };
      }
      rows = rows.filter(
        (r) => r.due_at !== undefined && Date.parse(r.due_at) <= cutoff,
      );
    }
    if (filter.limit !== undefined) {
      rows = rows.slice(0, filter.limit);
    }
    const unreadable = cache.unreadable.map((row, position) => {
      const id = rowIdOf(row);
      return { ...(id === undefined ? {} : { id }), position, hash: sha256(JSON.stringify(row)) };
    });
    const unreadableRuns = runs.unreadable?.map(entry => ({ ...entry })) ?? [];
    return {
      status: "ok",
      items: rows,
      ...(unreadable.length > 0 ? { unreadableRows: unreadable } : {}),
      ...(unreadableRuns.length > 0 ? { unreadableRuns } : {}),
      ...(this.repeatedKey ? { writesRefused: "work-board-duplicate-key" as const }
        : this.runsUnreadable && runs.pendingReview ? { writesRefused: "work-board-runs-unreadable" as const } : {}),
    };
  }

  // Fetch one item by id.
  /** The item ids the board file on disk holds: listed rows (provisional ones included) and entries that do not validate but name
   * an id. One read; it changes nothing. A board that cannot be read, or is missing, throws, so a caller keeps what hangs off its
   * rows (stage sessions). */
  async heldItemIds(): Promise<ReadonlySet<number>> {
    const onDisk = await readBoardOnDisk(this.filePath);
    if (!onDisk) throw new Error("Work board file cannot be read");
    const ids = new Set<number>(onDisk.board.items.map((item) => item.id));
    for (const row of onDisk.board.unreadable) {
      const id = rowIdOf(row);
      if (id !== undefined) ids.add(id);
    }
    return ids;
  }

  async get(id: number): Promise<WorkItemGetResult> {
    await this.ensureLoaded();
    const item = this.cache.items.find((i) => i.id === id);
    if (!item) return { status: "not_found", itemId: id };
    const runError = namesTemplateRun(item) ? templateRunError(item, await this.runs.view()) : undefined;
    return { status: "found", itemId: id, item: decorate(cloneItem(item), this.now(), runError) };
  }

  /** The run's authority to start an outward effect: one signal per run, handed to every final launch point of its effects. It is
   * aborted synchronously, and never restored, by Stop or a delete that reaches its board write, even if that write fails. */
  runAuthority(itemId: number, runId: string): AbortSignal {
    return this.authorityOf(itemId, runId).signal;
  }

  /** Revoke a run's authority for good: Stop, or its row removed. */
  revokeRun(itemId: number, runId: string): void {
    this.authorityOf(itemId, runId).abort(new WorkflowRunRevoked());
  }

  /** Synchronous effect admission: the run's authority stands and the board the last commit published still names it on its row. */
  admitsRunEffect(itemId: number, runId: string, authority = this.runAuthority(itemId, runId)): boolean {
    return !authority.aborted && this.names(itemId, runId);
  }

  /** A fresh approval for a settled run has its own lifetime, bounded by deletion of the row. */
  settledOutputAuthority(itemId: number, runId: string): AbortSignal {
    return this.authorityOf(itemId, runId, this.settledOutputAuthorities).signal;
  }

  /** Whether the board the last commit published names the run on its row. */
  private names(itemId: number, runId: string): boolean {
    return this.cache.items.some(item => item.id === itemId && item.runId === runId);
  }

  private authorityOf(itemId: number, runId: string, authorities = this.authorities): AbortController {
    const key = `${itemId}#${runId}`;
    let authority = authorities.get(key);
    if (!authority) {
      authority = new AbortController();
      authorities.set(key, authority);
    }
    return authority;
  }

  /** The template run a row names, read from the run file only. A run stored for another row is refused. */
  async getRun(id: number): Promise<WorkflowRunReadResult> {
    await this.ensureLoaded();
    const runId = this.cache.items.find((i) => i.id === id)?.runId;
    if (runId === undefined) return { status: "not-found" };
    const result = await this.runs.get(runId);
    return result.status === "found" && result.run.itemId !== id ? { status: "invalid" } : result;
  }

  /** Change the template run a row names, under the board lock so the row cannot move to another run meanwhile. `mutate` runs only
   * while the board file on disk shows the row naming the run, and the stored run belongs to that row. `not-found` when that board shows
   * the row gone or naming a newer run, `row-lost` when the row is there without naming or holding the run or is lost, `board-unread` while the
   * board file shows nothing or the row does not validate. A missing or unreadable board is never read as empty, and is left as it is.
   * `mutate` requests an end, which settleRun writes, only as completed, denied, failed or stopped (`cause-refused` otherwise). */
  async updateRun(id: number, runId: string, mutate: (run: WorkflowRunRecord) => WorkflowRunRecord | RunEnd | null, authority?: WorkDecisionAuthority): Promise<WorkflowRunWriteResult | { status: "board-unread" | "row-lost" | "cause-refused" }> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const snapshot = await readBoardOnDisk(this.filePath);
      // Publish a repaired row from the same locked read that authorizes the run update.
      if (snapshot) this.cache = snapshot.board;
      const row = snapshot?.standing({ itemId: id, runId });
      if (row === "gone" || row === "moved") return { status: "not-found" };
      if (row === "unnamed" || row === "lost") return { status: "row-lost" };
      if (row !== "named") return { status: "board-unread" };
      return this.runs.settleRun(runId, (run) => {
        requireTemplate(run.itemId === id, "invalid-template-run");
        return mutate(run);
      }, cause => ROW_ENDS.has(cause), authority);
    });
  }

  /** For the engine: write a run by its id alone, once its row was removed or lost, under the board lock. `step` may end it only as
   * `cause`, and only while the run, classified again from the board file on disk and the run file inside its lock, still has the class
   * that cause needs (`cause-refused` otherwise). */
  async settleRemovedRun(id: number, runId: string, cause: RunRemovalCause, step: (run: WorkflowRunRecord) => WorkflowRunRecord | RunEnd | null): Promise<WorkflowRunWriteResult | { status: "cause-refused" }> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const onDisk = await readBoardOnDisk(this.filePath);
      return this.runs.settleRun(runId, run => run.itemId === id ? step(run) : null,
        (ends, facts) => ends === cause && onDisk !== undefined && classOn(onDisk, facts, { itemId: id, runId }) === REMOVAL_CLASS[cause]);
    });
  }

  async create(input: WorkItemCreateInput, remoteAuthority?: WorkDecisionAuthority): Promise<
    Extract<WorkItemCreateResult, { status: "invalid" }> | { status: "created"; itemId: number; item: ReturnType<typeof decorate> }
  > {
    await this.ensureLoaded();
    if (input.templateId !== undefined && !isTemplateId(input.templateId)) return { status: "invalid", reason: "invalid templateId" };
    const title = (input.title ?? "").trim();
    if (!title) {
      return { status: "invalid", reason: "title is required and must be non-empty" };
    }
    if (title.length > MAX_TITLE_LENGTH) {
      return { status: "invalid", reason: `title exceeds ${MAX_TITLE_LENGTH} chars` };
    }
    if (input.detail !== undefined && input.detail.length > MAX_DETAIL_LENGTH) {
      return { status: "invalid", reason: `detail exceeds ${MAX_DETAIL_LENGTH} chars` };
    }
    if (input.status !== undefined && !isStatus(input.status)) {
      return { status: "invalid", reason: `invalid status: ${String(input.status)}` };
    }
    if (input.priority !== undefined && !isPriority(input.priority)) {
      return { status: "invalid", reason: `invalid priority: ${String(input.priority)}` };
    }
    if (input.due_at !== undefined && Number.isNaN(Date.parse(input.due_at))) {
      return { status: "invalid", reason: "due_at is not a valid ISO timestamp" };
    }
    const projectRoot = normalizeOptionalString(input.projectRoot, MAX_PROJECT_ROOT_LENGTH);
    const projectName = normalizeOptionalString(input.projectName, MAX_PROJECT_NAME_LENGTH);
    let provisional: { itemId: number; marker: RemoteProvisionalStart } | undefined;

    return withInProcessFileQueue(this.filePath, async () => {
      // A legacy board copy left started is made whole first: no row goes on a board the copy is still to be written to or marked done on.
      if (await this.legacyCopyHolds(true)) return { status: "invalid" as const, reason: "work-board-copy-pending" };
      const board = await this.readBoard();
      // A damaged board file that could not be moved aside is left byte for byte as it is.
      if (board.unmoved) return { status: "invalid" as const, reason: "work-board-file-not-set-aside" };
      // The id comes from the run file's row-id floor, above every id this board shows, and the floor is advanced before the row is
      // written: no id is issued twice, whatever board file is read. While the floor cannot be read or stored, no row is added.
      const id = await this.runs.issueRowId(board.nextId - 1).catch((error: unknown) => {
        log.warn("[work-board-store] no row id was issued: %s", (error as Error).message);
        return error instanceof WorkBoardWriteRefusal ? error : undefined;
      });
      if (id instanceof WorkBoardWriteRefusal) return { status: "invalid" as const, reason: id.code };
      if (id === undefined) return { status: "invalid" as const, reason: "work-item-ids-unavailable" };
      if (id === "exhausted") return { status: "invalid" as const, reason: "work-item-ids-exhausted" };
      if (board.unread) {
        // Written over a board that showed none of its rows: a row below this id that it does not list is lost, never gone.
        if (id > 1) board.unknownBelow = id;
        delete board.unread;
      }
      const nowMs = this.now();
      const iso = new Date(nowMs).toISOString();
      const status: WorkItemStatusStored = input.status ?? "planned";
      const item: WorkItem = {
        ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
        id,
        title,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        status,
        priority: input.priority ?? "medium",
        ...(input.due_at !== undefined ? { due_at: input.due_at } : {}),
        ...(projectRoot ? { projectRoot } : {}),
        ...(projectName ? { projectName } : {}),
        created_at: iso,
        updated_at: iso,
        ...(status === "completed" ? { completed_at: iso } : {}),
      };
      if (remoteAuthority) {
        requireTemplate(item.templateId !== undefined, "invalid-template-run");
        item.remoteProvisional = {
          createdAt: iso, mutationRevision: mutationRevision(item),
          ...(projectRoot ? { workspace: { runId: randomUUID(), projectRoot } } : {}),
        };
        provisional = { itemId: id, marker: item.remoteProvisional };
        this.activeProvisionalStarts.add(id);
      }
      board.nextId = id + 1;
      board.items.push(item);
      try { await this.commit(board, {}, remoteAuthority?.isCurrent); }
      catch (error) {
        this.activeProvisionalStarts.delete(id);
        if (error instanceof WorkDecisionAuthorityError) return { status: "invalid" as const, reason: error.code };
        if (error instanceof WorkBoardWriteRefusal) return { status: "invalid" as const, reason: error.code };
        throw error;
      }
      await appendActivity(this.activity, {
        kind: "created",
        itemId: item.id,
        title: item.title,
        ts: iso,
      });
      return {
        status: "created" as const,
        itemId: item.id,
        item: decorate(cloneItem(item), nowMs),
      };
    }).catch(async (error: unknown) => {
      // Retract after leaving the file queue so rollback can read the landed row under the same lock.
      if (provisional) await this.rollbackProvisionalTemplateStart(provisional.itemId, provisional.marker);
      throw error;
    });
  }

  // Apply a partial update to a single item.
  async update(id: number, patch: WorkItemUpdateInput): Promise<WorkItemUpdateResult> {
    await this.ensureLoaded();
    const keys = Object.keys(patch ?? {}) as (keyof WorkItemUpdateInput)[];
    if (keys.length === 0) {
      return {
        status: "invalid",
        itemId: id,
        reason: "at least one of title / detail / due_at / priority must be provided",
      };
    }
    // Run fields and the plan decision are engine-written; a patch naming any other field is refused, never silently ignored.
    const unknown = keys.filter((key) => !UPDATABLE_FIELDS.has(key));
    if (unknown.length > 0) {
      return { status: "invalid", itemId: id, reason: `fields not updatable: ${unknown.join(", ")}` };
    }
    if (typeof patch.title === "string" && patch.title.trim().length === 0) {
      return { status: "invalid", itemId: id, reason: "title cannot be empty — omit the field instead" };
    }
    if (typeof patch.title === "string" && patch.title.trim().length > MAX_TITLE_LENGTH) {
      return { status: "invalid", itemId: id, reason: `title exceeds ${MAX_TITLE_LENGTH} chars` };
    }
    if (typeof patch.detail === "string" && patch.detail.length > MAX_DETAIL_LENGTH) {
      return { status: "invalid", itemId: id, reason: `detail exceeds ${MAX_DETAIL_LENGTH} chars` };
    }
    if (patch.priority !== undefined && !isPriority(patch.priority)) {
      return { status: "invalid", itemId: id, reason: `invalid priority: ${String(patch.priority)}` };
    }
    if (typeof patch.due_at === "string" && Number.isNaN(Date.parse(patch.due_at))) {
      return { status: "invalid", itemId: id, reason: "due_at is not a valid ISO timestamp" };
    }

    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const updated: WorkItem = { ...board.items[idx] };
      if (typeof patch.title === "string") updated.title = patch.title.trim();
      if ("detail" in patch) {
        if (patch.detail === null) delete updated.detail;
        else if (patch.detail !== undefined) updated.detail = patch.detail;
      }
      if ("due_at" in patch) {
        if (patch.due_at === null) delete updated.due_at;
        else if (patch.due_at !== undefined) updated.due_at = patch.due_at;
      }
      if (patch.priority !== undefined) updated.priority = patch.priority;
      const nowMs = this.now();
      updated.updated_at = new Date(nowMs).toISOString();
      board.items[idx] = updated;
      await this.commit(board, { drops: true });
      await appendActivity(this.activity, {
        kind: "updated",
        itemId: updated.id,
        title: updated.title,
        ts: updated.updated_at,
      });
      return {
        status: "updated" as const,
        itemId: id,
        item: decorate(cloneItem(updated), nowMs),
      };
    });
  }

  // Write exactly one activity row inside the lock; complete/reopen wrappers supply their domain verb without a second append.
  async transition(
    id: number,
    to: WorkItemStatusStored,
    activityKind: "transitioned" | "completed" | "reopened" = "transitioned",
    expectedRevision?: string,
  ): Promise<WorkItemTransitionResult> {
    if (!isStatus(to)) {
      return { status: "invalid", itemId: id, reason: `invalid target status: ${String(to)}` };
    }
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const nowMs = this.now();
      const iso = new Date(nowMs).toISOString();
      const current = board.items[idx];
      if (expectedRevision !== undefined && expectedRevision !== mutationRevision(current)) {
        this.cache = cacheOf(board);
        return { status: "invalid" as const, itemId: id, reason: "work-item-changed" };
      }
      // Reopening a settled result has the derived Review destination.
      const target = current.status === "completed" && current.runStatus === "completed" && current.output?.trim() && to === "in_progress" ? "review" : to;
      const refusal = workBoardMoveRefusal(current, target);
      if (refusal) {
        this.cache = cacheOf(board);
        const missing = namesTemplateRun(current) && await this.runs.view().then(runs => runRecordMissing(current, runs), () => false);
        return { status: "invalid" as const, itemId: id, reason: missing ? "template-run-not-found" : refusal };
      }
      const from = current.status;
      const updated: WorkItem = { ...board.items[idx], status: to, updated_at: iso };
      if (to === "completed") updated.completed_at = iso;
      else delete updated.completed_at;
      board.items[idx] = updated;
      await this.commit(board);
      await appendActivity(this.activity, {
        kind: activityKind,
        itemId: updated.id,
        title: updated.title,
        // `from`/`to` carry the status pair for the lifecycle reconstruction regardless of which verb labelled the row.
        from,
        to,
        ts: iso,
      });
      return {
        status: "transitioned" as const,
        itemId: id,
        to,
        item: decorate(cloneItem(updated), nowMs),
      };
    });
  }

  // Transition to `completed`, mapping the envelope to a complete result.
  async complete(id: number, expectedRevision?: string): Promise<WorkItemCompleteResult> {
    const result = await this.transition(id, "completed", "completed", expectedRevision);
    if (result.status === "transitioned") {
      return { status: "completed", itemId: result.itemId, item: result.item };
    }
    return result;
  }

  // Transition back to `in_progress`, mapping the envelope to a reopen result.
  async reopen(id: number, expectedRevision?: string): Promise<WorkItemReopenResult> {
    const result = await this.transition(id, "in_progress", "reopened", expectedRevision);
    if (result.status === "transitioned") {
      return { status: "reopened", itemId: result.itemId, item: result.item };
    }
    return result;
  }

  // Only the engine writes run phases; user or model patches cannot forge them and unknown IDs never create records.
  async setRunStatus(
    id: number,
    runStatus: WorkItemRunStatus,
    authority?: WorkDecisionAuthority,
  ): Promise<WorkItemUpdateResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const nowMs = this.now();
      const iso = new Date(nowMs).toISOString();
      const updated: WorkItem = {
        ...board.items[idx],
        runStatus,
        runUpdatedAt: iso,
      };
      board.items[idx] = updated;
      if (authority && !await authority.refreshCurrent()) throw new WorkDecisionAuthorityError();
      await this.commit(board, {}, authority?.isCurrent);
      await appendActivity(this.activity, {
        kind: runStatusActivityKind(runStatus),
        itemId: updated.id,
        title: updated.title,
        to: runStatus,
        ts: iso,
      });
      return {
        status: "updated" as const,
        itemId: id,
        item: decorate(cloneItem(updated), nowMs),
      };
    });
  }

  // Start a fresh capped history entry and reset latest fields without overwriting prior history or transcripts. A template run
  // stores its pin, start authority and stage state in the run file first; the row then names that run by runId and nothing else.
  async beginRun(id: number, runId: string, startedAt: string, pin?: TemplateRunStart, authority?: WorkDecisionAuthority): Promise<WorkItemUpdateResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const prior = board.items[idx];
      if (prior.templateId !== undefined && !pin) {
        this.cache = cacheOf(board);
        return { status: "invalid" as const, itemId: id, reason: "template-run-unavailable" };
      }
      const remoteStart = pin?.source?.kind === "tailnet-create-and-run";
      const reserved = prior.remoteProvisional?.workspace;
      if (remoteStart ? !prior.remoteProvisional || prior.runId !== undefined || !authority || (reserved && reserved.runId !== runId) : prior.remoteProvisional !== undefined) {
        return { status: "invalid" as const, itemId: id, reason: "template-run-unavailable" };
      }
      if (pin) requireTemplate(prior.templateId === pin.templateId && pin.source !== undefined, "invalid-template-run");
      if (pin && pin.source.kind !== "schedule-attachment") requireTemplate(projectRootKey(pin.source.projectRoot) === projectRootKey(prior.projectRoot), "project-mismatch");
      if (prior.status === "completed") {
        this.cache = cacheOf(board);
        return { status: "invalid" as const, itemId: id, reason: "work-item-completed" };
      }
      // Judged against the board as it is on disk until the row write below lands.
      const retain = this.retention((await readBoardOnDisk(this.filePath))?.standing ?? (() => "unreadable"));
      if (pin) {
        const stored = await this.runs.put(structuredClone({
          runId, itemId: id, pin: { templateId: pin.templateId, version: pin.version, graphHash: pin.graphHash },
          runStartedBy: pin.source, startedAt, stageRuns: pin.stageRuns,
        }), retain, authority);
        if (stored.status !== "stored") {
          this.cache = cacheOf(board);
          if (stored.status === "refused" && authority) return { status: "invalid" as const, itemId: id, reason: WORK_DECISION_AUTHORITY_REVOKED };
          return { status: "invalid" as const, itemId: id, reason: stored.status === "pending-review" ? "template-runs-pending-review" : stored.status === "too-large" ? "template-runs-too-large" : "invalid-template-run" };
        }
      }
      const history = [
        ...(prior.runHistory ?? []),
        { runId, startedAt, status: "planning" as WorkItemRunStatus },
      ];
      const capped =
        history.length > RUN_HISTORY_CAP ? history.slice(history.length - RUN_HISTORY_CAP) : history;
      const updated: WorkItem = {
        ...prior,
        runStatus: "planning",
        runId,
        runUpdatedAt: startedAt,
        runHistory: capped,
      };
      delete updated.plan;
      delete updated.output;
      delete updated.runSessionId;
      delete updated.planApproval;
      board.items[idx] = updated;
      // An entry the cap drops takes its run id out of the row: the write guard refuses it for a run that is not settled.
      try { await this.commit(board, { selectsRun: true, drops: capped.length < history.length ? true : undefined }, authority?.isCurrent); }
      catch (error) {
        if (pin) await this.settleUnstarted(id, runId).catch((cleanup: Error) => log.warn("[work-board-store] a failed run start was not settled: %s", cleanup.message));
        if (error instanceof WorkDecisionAuthorityError) return { status: "invalid" as const, itemId: id, reason: error.code };
        throw error;
      }
      // The run this row named until now is in its history only from this write on.
      if (pin) await this.pruneAfterWrite(this.retention(boardStanding(board)));
      await appendActivity(this.activity, {
        kind: "run-planned",
        itemId: id,
        title: updated.title,
        to: "planning",
        ts: startedAt,
      });
      return {
        status: "updated" as const,
        itemId: id,
        item: decorate(cloneItem(updated), Date.parse(startedAt)),
      };
    });
  }

  // At boot, and at the recovery of an unreadable episode (see recoverRuns), active persisted phases no process runs (`live` names
  // those that one does) are dead; mark them error and close history so items become runnable again.
  // A crash is not a user stop, so it never becomes cancelled; terminal statuses (cancelled included) are left as they are. A row
  // that names a template run is left to the engine, which adopts the run back from its record; one whose run has no record is shown
  // as such until the user clears it (clearMissingRun), and is never written here.
  async reconcileInterruptedRuns(live: (itemId: number) => boolean = () => false): Promise<number> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const iso = new Date(this.now()).toISOString();
      let count = 0;
      for (let i = 0; i < board.items.length; i++) {
        const it = board.items[i];
        if (namesTemplateRun(it) || live(it.id)) continue;
        // A plan waiting for the user's decision belongs to no process: it stays, with its stored decision object, as long as that
        // object is whole and still matches the stored plan. Anything less cannot be decided safely and becomes error like the rest.
        if (it.runStatus === "awaiting_approval" && isDecidablePlan(it)) continue;
        if (
          it.runStatus === "planning" ||
          it.runStatus === "awaiting_approval" ||
          it.runStatus === "executing"
        ) {
          board.items[i] = endedInterrupted(it, iso);
          count += 1;
        }
      }
      if (count > 0) await this.commit(board);
      else this.cache = cacheOf(board);
      if (count > 0) log.info("[work-board-store] reconciled %d interrupted run(s) → error", count);
      return count;
    });
  }

  /** The first permitted event once the run file reads again ends an unreadable episode: reconcileInterruptedRuns, as at boot, leaves
   * each row `live` names alone. A refused write is not replayed. Nothing while no episode is open or the file still cannot be read; a
   * reconcile that fails keeps the episode open for the next event. */
  recoverRuns(live: (itemId: number) => boolean): Promise<void> {
    if (!this.runsUnreadable) return this.recovering ?? Promise.resolve();
    this.recovering ??= (async () => {
      if ((await this.runs.heldRuns()) === undefined) return;
      this.runsUnreadable = false;
      try {
        await this.reconcileInterruptedRuns(live);
      } catch (error) {
        this.runsUnreadable = true;
        throw error;
      }
    })().finally(() => { this.recovering = null; });
    return this.recovering;
  }

  /** The user's clear of a row whose run has no record (`template-run-not-found`): the row as its card showed it ends error and its
   * history entry closes, as reconcile closes an interrupted run. Nothing starts or stops and no activity is written. Refused unless the
   * row is still exactly that and the run file still holds no record of the run. A run file that cannot be read throws. */
  async clearMissingRun(id: number, expectedRevision: string, runId: string): Promise<WorkItemUpdateResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id && mutationRevision(i) === expectedRevision);
      const current = board.items[idx];
      if (!current || current.runId !== runId || !runRecordMissing(current, await this.runs.view())) {
        this.cache = cacheOf(board);
        return board.items.some((i) => i.id === id) ? { status: "invalid" as const, itemId: id, reason: "work-item-changed" } : { status: "not_found" as const, itemId: id };
      }
      const nowMs = this.now();
      board.items[idx] = endedInterrupted(current, new Date(nowMs).toISOString());
      await this.commit(board);
      return { status: "updated" as const, itemId: id, item: decorate(cloneItem(board.items[idx]), nowMs) };
    });
  }

  // Point the run at the execute child once it links. Only the session id changes: the phase is already `executing` and its activity
  // entry was written by setRunStatus, so this write appends no activity (a second entry would duplicate the run in reports).
  async setRunSessionId(id: number, runSessionId: string): Promise<WorkItemUpdateResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const nowMs = this.now();
      const updated: WorkItem = {
        ...board.items[idx],
        runSessionId,
        runUpdatedAt: new Date(nowMs).toISOString(),
      };
      board.items[idx] = updated;
      await this.commit(board);
      return {
        status: "updated" as const,
        itemId: id,
        item: decorate(cloneItem(updated), nowMs),
      };
    });
  }

  // Only the engine writes terminal results; undefined preserves fields, null clears them, and values replace them.
  // Clear stale plan/output/session fields so a failed new run cannot display an old success.
  async setRunResult(id: number, result: RunResultPatch): Promise<WorkItemUpdateResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const nowMs = this.now();
      const iso = new Date(nowMs).toISOString();
      const updated = withRunResult(board.items[idx], result, iso);
      board.items[idx] = updated;
      await this.commit(board);
      await appendActivity(this.activity, {
        kind: runStatusActivityKind(result.runStatus),
        itemId: updated.id,
        title: updated.title,
        to: result.runStatus,
        ts: iso,
      });
      return {
        status: "updated" as const,
        itemId: id,
        item: decorate(cloneItem(updated), nowMs),
      };
    });
  }

  /** Record one notice per failed attempt while the Board still owns the live run. The activity record survives adoption. */
  async recordWorkflowRetry(itemId: number, runId: string, stageId: string, attempt: number): Promise<boolean> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const authority = this.runAuthority(itemId, runId);
      const board = await this.readBoard();
      const item = board.items.find(row => row.id === itemId && row.runId === runId);
      if (!item || authority.aborted) return false;
      return appendActivity(this.activity, {
        kind: "run-needs-attention", itemId, runId, stageId, attempt, title: item.title,
        to: "awaiting_retry", ts: new Date(this.now()).toISOString(),
      }, () => !authority.aborted);
    });
  }

  // The plan child finished: store the plan and its pending decision in one write, so no reader (or a restart) ever sees a run awaiting
  // approval without the decision object. `itemDigest` is the digest of the item snapshot the plan prompt was built from, never the
  // item as it is now: an edit made while the child was planning must leave the plan stale. Refused (null) when the run moved on.
  async setPlanAwaitingApproval(
    id: number,
    input: { runId: string; plan: string; runSessionId: string; revision: number; itemDigest: string; agentName?: string },
  ): Promise<WorkItemUpdateResult | null> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const, itemId: id };
      }
      const current = board.items[idx];
      if (current.runId !== input.runId || current.runStatus !== "planning") {
        this.cache = cacheOf(board);
        return null;
      }
      const nowMs = this.now();
      const iso = new Date(nowMs).toISOString();
      const updated = withRunResult(current, { runStatus: "awaiting_approval", plan: input.plan, runSessionId: input.runSessionId }, iso);
      updated.planApproval = {
        runId: input.runId,
        planHash: planHashOf(input.plan),
        itemDigest: input.itemDigest,
        requestedAt: iso,
        status: "pending",
        revision: input.revision,
        ...(input.agentName !== undefined ? { agentName: input.agentName } : {}),
      };
      board.items[idx] = updated;
      await this.commit(board);
      await appendActivity(this.activity, {
        kind: runStatusActivityKind("awaiting_approval"),
        itemId: updated.id,
        title: updated.title,
        to: "awaiting_approval",
        ts: iso,
      });
      return { status: "updated" as const, itemId: id, item: decorate(cloneItem(updated), nowMs) };
    });
  }

  // Record the user's decision on the pending plan. Every check runs inside the board lock against the stored item, so two decisions for
  // the same plan cannot both pass: the second finds the approval no longer pending. The decision is written before anything acts on it;
  // approve moves the run to executing and request_changes back to planning in the same write, and reject ends the run as denied.
  async decidePlan(id: number, input: PlanDecisionInput, authority?: WorkDecisionAuthority): Promise<PlanDecisionResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      // The board is mutated below, so the cache takes it only after the write lands; a refusal caches the board as read.
      const refuse = (reason: Extract<PlanDecisionResult, { status: "refused" }>["reason"]): PlanDecisionResult => {
        this.cache = cacheOf(board);
        return { status: "refused" as const, reason };
      };
      const idx = board.items.findIndex((i) => i.id === id);
      if (idx === -1) return refuse("not_found");
      const current = board.items[idx];
      const approval = current.planApproval;
      if (
        current.runStatus !== "awaiting_approval" ||
        approval === undefined ||
        approval.status !== "pending" ||
        current.runId !== input.runId ||
        approval.runId !== input.runId
      ) {
        return refuse("not_pending");
      }
      if (typeof current.plan !== "string" || approval.planHash !== planHashOf(current.plan) || input.planHash !== approval.planHash) {
        return refuse("plan_mismatch");
      }
      // A stale plan can still be sent back for changes (that re-plans the current item) or rejected; it cannot be approved.
      if (input.status === "approved" && approval.itemDigest !== itemDigestOf(current)) {
        return refuse("plan_stale");
      }
      const nowMs = this.now();
      const iso = new Date(nowMs).toISOString();
      const decided: WorkPlanApproval = {
        ...approval,
        status: input.status,
        decidedAt: iso,
        ...(input.note !== undefined ? { note: input.note } : {}),
      };
      if (input.note === undefined) delete decided.note;
      const nextRunStatus: WorkItemRunStatus =
        input.status === "approved" ? "executing" : input.status === "rejected" ? "denied" : "planning";
      const updated = withRunResult(current, { runStatus: nextRunStatus }, iso);
      updated.planApproval = decided;
      if (authority && !await authority.refreshCurrent()) return refuse(WORK_DECISION_AUTHORITY_REVOKED);
      board.items[idx] = updated;
      try {
        await this.commit(board, {}, authority?.isCurrent);
      } catch (error) {
        if (error instanceof WorkDecisionAuthorityError) return { status: "refused", reason: error.code };
        throw error;
      }
      await appendActivity(this.activity, {
        kind: runStatusActivityKind(nextRunStatus),
        itemId: updated.id,
        title: updated.title,
        to: nextRunStatus,
        ts: iso,
      });
      return { status: "decided" as const, item: decorate(cloneItem(updated), nowMs), planApproval: { ...decided } };
    });
  }

  /** Delete the listed row `id`; given `expectedRevision`, only while the row is still as that revision says. The run the deleted row named
   * is returned and told to the engine as its row deleted by the user. An unsettled run of that row is first marked so in the run file
   * (see WorkflowRunStore.markDeleted); a mark that cannot be stored refuses the delete. */
  async remove(id: number, expectedRevision?: string): Promise<WorkItemDeleteResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const item = board.items.find((i) => i.id === id);
      if (!item || (expectedRevision !== undefined && expectedRevision !== mutationRevision(item))) {
        this.cache = cacheOf(board);
        return item ? { status: "invalid" as const, itemId: id, reason: "work-item-changed" } : { status: "not_found" as const, itemId: id };
      }
      return this.removeFromBoard(board, item);
    });
  }

  /** An adoption pass in this process may race an in-flight Create and run. */
  hasActiveProvisionalStart(itemId: number): boolean {
    return this.activeProvisionalStarts.has(itemId);
  }

  /** Accept the first launch of the run named by the provisional row. */
  async acceptProvisionalTemplateStart(itemId: number, runId: string, authority: WorkDecisionAuthority, canLaunch: () => boolean, launch: () => void): Promise<void> {
    await this.ensureLoaded();
    await withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const current = board.items.find(item => item.id === itemId);
      if (!current?.remoteProvisional || current.runId !== runId) throw new WorkflowTemplateError("invalid-template-run");
      if (!await authority.refreshCurrent()) throw new WorkDecisionAuthorityError();
      delete current.remoteProvisional;
      await this.commit(board, {}, () => authority.isCurrent() && canLaunch(), launch);
      this.activeProvisionalStarts.delete(itemId);
    });
  }

  /** Retract only the run allocated for this remote create. Any independent edit keeps the row. */
  async rollbackProvisionalTemplateStart(itemId: number, created: RemoteProvisionalStart, runId?: string, workspaceCleaned = false): Promise<void> {
    this.activeProvisionalStarts.delete(itemId);
    await this.ensureLoaded();
    await withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const index = board.items.findIndex(item => item.id === itemId);
      const current = board.items[index];
      if (!current || current.remoteProvisional?.createdAt !== created.createdAt
        || current.remoteProvisional.mutationRevision !== created.mutationRevision
        || (current.runId !== undefined && current.runId !== runId)
        || current.runHistory?.some(entry => entry.runId !== runId)) {
        this.cache = cacheOf(board);
        return;
      }

      const retained = { ...current };
      delete retained.remoteProvisional;
      if (current.runId !== undefined) {
        const run = await this.runs.get(current.runId);
        if (run.status !== "found" || run.run.itemId !== itemId
          || run.run.runStartedBy.kind !== "tailnet-create-and-run" || run.run.settled === undefined) {
          throw new Error("run-state-unavailable");
        }
        delete retained.runId;
        delete retained.runStatus;
        delete retained.runUpdatedAt;
        delete retained.runHistory;
        delete retained.runSessionId;
        delete retained.plan;
        delete retained.planApproval;
        delete retained.output;
      }

      // Hand off unresolved cleanup in the same board write that retracts the start.
      const workspace = current.remoteProvisional.workspace;
      if (workspace && !workspaceCleaned) {
        const projects = provisionalWorkspaces(board);
        projects.set(workspace.runId, { itemId, projectRoot: workspace.projectRoot });
        setProvisionalWorkspaces(board, projects);
      }
      // Compare the item fields after removing the provisional run's own changes.
      if (mutationRevision(retained) === created.mutationRevision) {
        const removed = await this.removeFromBoard(board, current);
        if (removed.status === "invalid") throw new Error(removed.reason);
      } else {
        board.items[index] = retained;
        await this.commit(board, { drops: true, provisionalRetraction: true });
        await this.pruneAfterWrite(this.retention(boardStanding(board)));
      }
    });
  }

  private async removeFromBoard(board: BoardRead, item: WorkItem): Promise<WorkItemDeleteResult> {
    const id = item.id;
    const { runId } = item;
    const intent = runId === undefined ? undefined : { itemId: id, runId };
    const sha = intent === undefined ? undefined : storedSha(board, listedEntry(board, id));
    const operation: MarkerOp = { op: "row", ownIntent: true, ...(sha === undefined ? {} : { entrySha: sha }) };
    const marked = intent === undefined ? "none" : await this.publishIntent(intent, operation, heldOn(board));
    if (marked === "pending-review" || marked === "too-large") {
      this.cache = cacheOf(board);
      return { status: "invalid" as const, itemId: id, reason: marked === "pending-review" ? "template-runs-pending-review" : "template-runs-too-large" };
    }
    board.items = board.items.filter((i) => i !== item);
    try {
      await this.commit(board, { drops: true, deleted: intent, ...(item.remoteProvisional && { provisionalRetraction: true }) });
    } catch (error) {
      if (intent !== undefined) await this.settleFailedDelete(intent, error, (onDisk) => listsRow(onDisk, intent), operation, marked === "marked");
      throw error;
    }
    if (item.templateId !== undefined) await this.pruneAfterWrite(this.retention(boardStanding(board)));
    this.itemRemoved();
    const activity = appendActivity(this.activity, {
      kind: "deleted",
      itemId: id,
      title: item.title,
      ts: new Date(this.now()).toISOString(),
    });
    if (item.remoteProvisional) await activity.catch((error: unknown) => log.warn("Provisional retraction activity append failed: %s", (error as Error).message));
    else await activity;
    return { status: "deleted" as const, itemId: id, ...(runId === undefined ? {} : { runId }) };
  }

  // A delete's first step: its intent stored in the run file (see WorkflowRunStore.markDeleted), afresh over the markers `held` leaves
  // held. A refusal, or a file that does not read, wrote nothing; any other failure may still have landed, and as the board is untouched
  // an intent there is taken back. The failure is still reported.
  private async publishIntent(intent: DeleteIntent, operation: MarkerOp, held: (marker: DeleteMarker) => boolean): ReturnType<WorkflowRunStore["markDeleted"]> {
    try {
      return await this.runs.markDeleted(intent, held);
    } catch (error) {
      if (!(error instanceof WorkBoardWriteRefusal || error instanceof WorkflowTemplateError) && !(await this.runs.withdrawIntent(intent, operation))) {
        log.warn("[work-board-store] a delete intent was not taken back: its outcome is held as unknown");
      }
      throw error;
    }
  }

  // A delete whose board write failed: a refusal wrote nothing, and any other failure is read back from the board file on disk. Not
  // landed (`unlanded`), the intent is taken back; landed, it stays, inert until its class is due-delete, and the engine is told to read
  // the intents again; a board that shows nothing leaves the outcome unknown, stored as a marker of `operation` (see
  // WorkflowRunStore.markUnknown). An intent this delete did not store (`ownIntent` false) is another delete's: it is never taken back or
  // marked, only told again.
  private async settleFailedDelete(intent: DeleteIntent, error: unknown, unlanded: (onDisk: BoardOnDisk) => boolean, operation: MarkerOp, hasIntent = true): Promise<void> {
    const refused = error instanceof WorkBoardWriteRefusal;
    const onDisk = refused ? undefined : await readBoardOnDisk(this.filePath).catch(() => undefined);
    if (refused || (onDisk && unlanded(onDisk))) {
      if (hasIntent && operation.ownIntent && !(await this.runs.withdrawIntent(intent, operation))) log.warn("[work-board-store] a delete intent was not taken back: its outcome is held as unknown");
      this.finishKeptDelete(intent);
      return;
    }
    if (!hasIntent) return;
    if (!onDisk && operation.ownIntent) await this.runs.markUnknown(intent, operation);
    this.revokeRun(intent.itemId, intent.runId);
    this.rowDeleted.emit(intent);
  }

  private finishKeptDelete({ itemId, runId }: DeleteIntent): void {
    // Existing retry cards retain the aborted signal. A new gesture can authorize a settled output again.
    const key = `${itemId}#${runId}`;
    if (this.settledOutputAuthorities.get(key)?.signal.aborted) this.settledOutputAuthorities.delete(key);
    this.revokedRowKept.emit({ itemId, runId });
  }

  // The intent an invalid card's delete goes through, for the one open run bound to the entry's row id: the intent of that row's delete,
  // whose release the entry holds (`open`), or one it stores for itself when it holds the last string of that run in the file, so the
  // delete ends the run as its row removed. While a marker of that delete stays held on `board`, the open intent is stored afresh, as
  // this delete's own (`open` false). Either way listeners hear of it. Undefined otherwise: a delete taking out a run's id stays refused.
  private async ownIntent(entry: unknown, next: BoardFile, board: BoardRead): Promise<{ intent: DeleteIntent; open: boolean } | undefined> {
    const itemId = rowIdOf(entry);
    if (itemId === undefined) return undefined;
    const [listed, intents] = await Promise.all([this.runs.list(), this.runs.deleteIntents()]).catch(() => [undefined, undefined]);
    if (listed?.status !== "found") return undefined;
    const bound = listed.runs.filter((run) => run.settled === undefined && run.itemId === itemId);
    if (bound.length !== 1) return undefined;
    const intent = { itemId, runId: bound[0].runId };
    const open = intents?.some((stored) => stored.itemId === itemId && stored.runId === intent.runId) === true;
    const fresh = open && (await this.runs.markersOf(intent)).some(heldOn(board));
    return open || (heldIn(JSON.stringify(entry))(intent.runId) && !heldIn(boardText(next))(intent.runId)) ? { intent, open: open && !fresh } : undefined;
  }

  /** Delete, as an invalid card asks, the one entry of the board file that does not validate at `target.position` among them, while its
   * JSON still hashes to `target.hash`; every other entry, a twin by id or content included, stays. It must pass `allowed`, and it is
   * refused while it holds the only id in the file of a run that is not settled, unless it goes through its own intent (see ownIntent),
   * as a row's delete does. The file as it was is copied beside it first; there is no undo. */
  async removeUnreadable(target: { position: number; hash: string }, allowed: (row: unknown) => boolean): Promise<WorkBoardEntryDeleteResult> {
    await this.ensureLoaded();
    return withInProcessFileQueue(this.filePath, async () => {
      const board = await this.readBoard();
      const { position, hash } = target;
      const row: unknown = board.unreadable[position];
      if (!Number.isSafeInteger(position) || position < 0 || position >= board.unreadable.length || sha256(JSON.stringify(row)) !== hash) {
        this.cache = cacheOf(board);
        return { status: "invalid" as const, reason: "work-board-row-changed" as const };
      }
      if (!allowed(row)) {
        this.cache = cacheOf(board);
        return { status: "not_found" as const };
      }
      // Read again as the file it leaves: a twin left alone with its id is listed. Read so, it has no `unchanged` text: the file is copied.
      const next = hydrateBoard(fileOf({ ...board, unreadable: board.unreadable.filter((_, index) => index !== position) }));
      const own = await this.ownIntent(row, next, board);
      const sha = storedSha(board, row);
      const operation: MarkerOp = { op: "card", ownIntent: own?.open !== true, ...(sha === undefined ? {} : { entrySha: sha }) };
      const marked = own === undefined || own.open ? "none" : await this.publishIntent(own.intent, operation, heldOn(board));
      if (marked === "pending-review" || marked === "too-large") {
        this.cache = cacheOf(board);
        return { status: "invalid" as const, reason: marked === "pending-review" ? "work-board-runs-unreadable" as const : "template-runs-too-large" as const };
      }
      const copies = (entries: readonly unknown[]) => entries.filter((entry) => sha256(JSON.stringify(entry)) === hash).length;
      try {
        await this.commit(next, own === undefined ? { drops: true } : { drops: true, deleted: own.intent });
      } catch (error) {
        if (own !== undefined && (own.open || marked === "marked")) {
          await this.settleFailedDelete(own.intent, error, (onDisk) => copies(onDisk.board.unreadable) === copies(board.unreadable), operation);
        }
        throw error;
      }
      await this.pruneAfterWrite(this.retention(boardStanding(next)));
      this.itemRemoved();
      const id = rowIdOf(row);
      if (id === undefined) return { status: "deleted" as const };
      const title = (row as { title?: unknown }).title;
      await appendActivity(this.activity, {
        kind: "deleted",
        itemId: id,
        ...(typeof title === "string" ? { title } : {}),
        ts: new Date(this.now()).toISOString(),
      });
      return { status: "deleted" as const, itemId: id };
    });
  }

  /** Discard, as an unreadable run record card asks, the one entry of the run file that does not read as a run at `target.position`,
   * while its JSON still hashes to `target.hash`. It must pass `allowed`, given every entry of the board file on disk that names its run
   * id or could be the row it names: those with that id and those without a usable id; one naming a run or a row is refused while the
   * board file cannot be read. `allowed` answering `work-board-run-owner-unknown` refuses it as that. The run file as it was is copied
   * beside it first; there is no undo. Then the board's unknownBelow mark drops once nothing in the run file could be an unsettled run
   * below it. Without `allowed`, nothing is discarded. */
  async discardUnreadableRun(target: { position: number; hash: string }, allowed: (entry: unknown, rows: readonly unknown[]) => DiscardVerdict | Promise<DiscardVerdict> = () => false): Promise<WorkBoardEntryDeleteResult> {
    await this.ensureLoaded();
    let verdict = false as DiscardVerdict;
    const outcome = await this.runs.discardUnreadable(target, async (entry) => {
      const { itemId, runId } = typeof entry === "object" && entry !== null ? (entry as { itemId?: unknown; runId?: unknown }) : {};
      const byRow = Number.isSafeInteger(itemId);
      if (!byRow && typeof runId !== "string") verdict = await allowed(entry, []);
      else {
        const onDisk = await readBoardOnDisk(this.filePath);
        if (!onDisk) return false;
        verdict = await allowed(entry, [...onDisk.board.items, ...onDisk.board.unreadable].filter((row) =>
          (byRow && [undefined, itemId].includes(rowIdOf(row))) || (typeof runId === "string" && (row as { runId?: unknown } | null)?.runId === runId)));
      }
      return verdict === true;
    });
    if (outcome === "refused") return verdict === "work-board-run-owner-unknown" ? { status: "invalid", reason: verdict } : { status: "not_found" };
    if (outcome === "changed") return { status: "invalid", reason: "work-board-row-changed" };
    if (outcome === "too-large") return { status: "invalid", reason: "template-runs-too-large" };
    await this.pruneSettledRuns().catch((error: Error) => log.warn("[work-board-store] runs were not pruned after a discard: %s", error.message));
    return { status: "deleted" };
  }

  // Keep proposals separate from user-owned board rows within the same feature namespace.
  // Enforce granted kinds and per-kind capacity where the stored set is visible, never only in UI or API checks.

  // `proposals.json`, beside whichever `board.json` this store was built on.
  private proposalsPath(): string {
    return workBoardProposalsPath(this.filePath);
  }

  // Read `proposals.json`, dropping rows that are past their expiry and rows that do not parse. Expiry is a read-time sweep rather than a timer: a
  // stale proposal still stops being shown.
  private async readProposals(nowMs: number): Promise<ProposalsFile> {
    const raw = await readStoredJson<ProposalsFile>(
      this.proposalsPath(),
      () => ({ version: PROPOSALS_VERSION, proposals: [] }),
      (parsed) => {
        const file = parsed as ProposalsFile;
        if (!Array.isArray(file?.proposals)) {
          return { version: PROPOSALS_VERSION, proposals: [] };
        }
        return { version: PROPOSALS_VERSION, proposals: file.proposals.filter(isValidProposal) };
      },
      { validate: validProposals },
    );
    return {
      version: PROPOSALS_VERSION,
      proposals: raw.proposals.filter((p) => Date.parse(p.expiresAt) > nowMs),
    };
  }

  private async writeProposals(file: ProposalsFile): Promise<void> {
    await writeWorkBoardProposals(this.filePath, file, validProposals);
    this.proposalsChanged.emit();
  }

  // Every proposal still showable right now, newest update first.
  async listProposals(): Promise<WorkProposalListResult> {
    const nowMs = this.now();
    const file = await this.readProposals(nowMs);
    const live = file.proposals
      .filter((p) => isLiveProposal(p, nowMs))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { status: "ok", proposals: live.map((p) => ({ ...p })) };
  }

  // Close a card the user does not want. Sticky: a re-post keeps the mark.
  async dismissProposal(id: string): Promise<WorkProposalDismissResult> {
    const path = this.proposalsPath();
    return withInProcessFileQueue(path, async () => {
      const nowMs = this.now();
      const file = await this.readProposals(nowMs);
      const idx = file.proposals.findIndex((p) => p.id === id && isLiveProposal(p, nowMs));
      if (idx === -1) return { status: "not_found" as const, proposalId: id };
      file.proposals[idx] = {
        ...file.proposals[idx],
        dismissedAt: new Date(nowMs).toISOString(),
      };
      await this.writeProposals(file);
      return { status: "dismissed" as const, proposalId: id };
    });
  }

  // User-requested briefing output uses per-run and global caps.
  // Stable proposal IDs refresh duplicates without reopening dismissed or accepted cards.
  async fileBriefingProposals(
    inputs: readonly WorkProposalInput[],
  ): Promise<{ filed: string[]; refreshed: string[] }> {
    const path = this.proposalsPath();
    return withInProcessFileQueue(path, async () => {
      const nowMs = this.now();
      const file = await this.readProposals(nowMs);
      const filed: string[] = [];
      const refreshed: string[] = [];

      for (const input of inputs) {
        const normalized = normalizeProposalInput(input);
        if (!normalized.ok) {
          log.warn(
            "briefing proposal rejected (field=%s) — row dropped",
            normalized.field,
          );
          continue;
        }
        const key = input.key.trim();
        const id = proposalId(BRIEFING_PROPOSAL_SOURCE_ID, input.kind, key);
        const existingIdx = file.proposals.findIndex((p) => p.id === id);
        if (existingIdx === -1 && file.proposals.length >= MAX_PROPOSALS) {
          log.warn("briefing proposal dropped — host proposal cap reached");
          break;
        }
        const prior = existingIdx === -1 ? undefined : file.proposals[existingIdx];
        const proposal = composeProposal({
          id,
          kind: input.kind,
          key,
          pluginId: BRIEFING_PROPOSAL_SOURCE_ID,
          pluginLabel: BRIEFING_PROPOSAL_SOURCE_LABEL,
          normalized,
          nowMs,
          ...(prior ? { prior } : {}),
        });
        if (existingIdx === -1) {
          file.proposals.push(proposal);
          filed.push(id);
        } else {
          file.proposals[existingIdx] = proposal;
          refreshed.push(id);
        }
      }

      if (filed.length > 0 || refreshed.length > 0) await this.writeProposals(file);
      return { filed, refreshed };
    });
  }

  // Turn an accepted proposal into a work item through the ORDINARY create path — same validation and the same activity row as a card the
  // user typed. The proposal keeps `acceptedItemId` so the card stops showing and the item it became stays traceable to its source.
  async acceptProposal(
    id: string,
    project?: { projectRoot?: string; projectName?: string },
  ): Promise<WorkProposalAcceptResult> {
    const nowMs = this.now();
    const file = await this.readProposals(nowMs);
    const proposal = file.proposals.find((p) => p.id === id && isLiveProposal(p, nowMs));
    if (!proposal) return { status: "not_found", proposalId: id };

    const created = await this.create(proposalToWorkItemInput(proposal, project));
    if (created.status !== "created") {
      return { status: "invalid", reason: created.reason };
    }

    await withInProcessFileQueue(this.proposalsPath(), async () => {
      const current = await this.readProposals(this.now());
      const idx = current.proposals.findIndex((p) => p.id === id);
      if (idx === -1) return;
      current.proposals[idx] = { ...current.proposals[idx], acceptedItemId: created.itemId };
      await this.writeProposals(current);
    });

    return { status: "accepted", itemId: created.itemId, item: created.item };
  }
}
