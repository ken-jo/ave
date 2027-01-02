import type { GuidanceDropReason } from "./chat-origin.js";
import type { PendingWorkflowDecision, WorkflowRunPinView, WorkflowRunView, WorkflowStageActivityUpdate } from "./workflow-run-view.js";
import type { RemoteProvisionalStart, TemplateVersionPin } from "./workflow-template-types.js";
import type { EnvelopeToolRef, WorkItemStageRun } from "./workflow-template-types.js";
import type { WorktreeSeedFailure } from "./worktree-seed-failure.js";

/** Keep board contracts renderer-safe. Overdue is derived on read for incomplete items past due, never persisted. */

export type WorkItemStatusStored = "planned" | "in_progress" | "completed";

/** Overdue is computed on every read from incomplete status and due_at. */
export type WorkItemStatusResolved =
  | "planned"
  | "in_progress"
  | "completed"
  | "overdue";

/**
 * User-assigned priority bucket. `medium` is the default for new items.
 */
export type WorkItemPriority = "high" | "medium" | "low";

/** Run lifecycle is independent of board status; absent means never run, denied means the user rejected the plan, error means planning or
 * execution failed, and cancelled means the user stopped the execution (owner decision 2026-11-04: shown as stopped, never as an error). */
export type WorkItemRunStatus =
  | "idle"
  | "planning"
  | "awaiting_approval"
  | "executing"
  | "completed"
  | "denied"
  | "error"
  | "cancelled";

/** Persist ISO timestamps; unset optional fields are omitted rather than null. */
export interface WorkItem {
  /** The template this item was created from. Run state is never stored on the row: a template run is named by `runId` only. */
  templateId?: string;
  /** Present on disk until first-launch acceptance. Provisional rows are hidden from board lists. */
  remoteProvisional?: RemoteProvisionalStart;
  id: number;
  title: string;
  detail?: string;
  status: WorkItemStatusStored;
  priority: WorkItemPriority;
  due_at?: string;
  projectRoot?: string;
  projectName?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  // Run fields are engine-written and absent until first run; user/model patches must not forge results.
  runStatus?: WorkItemRunStatus;
  plan?: string;
  output?: string;
  /** The plan child's id while awaiting approval, replaced by the execute child's `childSessionId` as soon as that child links — links the run to its isolated session for audit/trace. */
  runSessionId?: string;
  runUpdatedAt?: string;
  runId?: string;
  /** Archive prior runs in this append-only index so reruns retain transcript history. */
  runHistory?: WorkItemRunHistoryEntry[];
  /** The user's decision on this run's plan (work approval, permission-decision-tree.md "Work approvals"). Engine-written only. */
  planApproval?: WorkPlanApproval;
}

/** Longest note the user may attach to a plan decision. */
export const MAX_PLAN_NOTE_LENGTH = 2000;

/** Inclusive bound on a stage's attempts. */
export const MAX_STAGE_ATTEMPTS = 3;

export type WorkPlanApprovalStatus = "pending" | "approved" | "rejected" | "changes_requested";

/** A plan approval is a work-level decision stored on the item, not a tool-approval card: it has no timeout and survives restart. */
export interface WorkPlanApproval {
  /** The run that produced the plan. */
  runId: string;
  /** sha256 of the stored plan, computed by the host. A decision binds to exactly this plan. */
  planHash: string;
  /** sha256 of the item's title, detail and projectRoot when the plan was made; a changed item makes the plan stale. */
  itemDigest: string;
  requestedAt: string;
  status: WorkPlanApprovalStatus;
  /** The user's note. A change request carries one; it reaches the re-plan child only as fenced non-principal guidance. */
  note?: string;
  decidedAt?: string;
  /** How many times the user asked for changes on this run. */
  revision: number;
  /** The named agent profile the run started with, so the execute phase uses the same model after the approval. */
  agentName?: string;
}

export type WorkPlanDecision = "approve" | "reject" | "request_changes";

/** What the renderer sends for a plan decision: the run and the hash of the plan it showed, never the plan text. */
export interface WorkPlanDecideInput {
  runId: string;
  planHash: string;
  decision: WorkPlanDecision;
  note?: string;
}

/** Why a plan decision was refused. not_pending: no pending approval for that run; plan_mismatch: the plan changed; plan_stale: the
 * item changed after the plan was made, so a change request must re-plan it. */
export type WorkPlanDecideRefusal =
  | "invalid-template-run"
  | "remote-controller-authority-revoked"
  | "not_found"
  | "not_pending"
  | "plan_mismatch"
  | "plan_stale"
  | "already_running"
  /** The plan was just stored and its run is still closing; the decision can be sent again in a moment. */
  | "plan_settling"
  | "note_required"
  | "note_too_long"
  | "note_invalid";

export type WorkPlanDecideResult =
  | { ok: true; status: Exclude<WorkPlanApprovalStatus, "pending"> }
  | { ok: false; reason: WorkPlanDecideRefusal };

/** The decide-plan IPC adds the boundary's own refusals and the outgoing PII redaction count, as steer does. */
export type WorkPlanDecideIpcResult =
  | { ok: true; status: Exclude<WorkPlanApprovalStatus, "pending">; redactedCount?: number }
  | { ok: false; reason: WorkPlanDecideRefusal | "user-gesture-required" | "invalid-input" };

export interface WorkItemResolved extends WorkItem {
  /** Renderer projections from the host-owned run record, never persisted on the row. */
  runPin?: TemplateVersionPin;
  workflowRunPins?: WorkflowRunPinView[];
  /** The runs of this row a schedule started (their run records say so), even one whose attachment is gone. A count over both the
   * schedule's runs and the row's history reads this to count such a fire once. */
  scheduledRunIds?: string[];
  pendingWorkflowDecisions?: PendingWorkflowDecision[];
  workflowRun?: WorkflowRunView;
  delegatedSessions?: { parentSessionId: string; childSessionId: string; title: string }[];
  /** The run this row names cannot be used: its stored entry is unreadable or belongs to another row, or the run file awaits review.
   * `template-run-not-found`: the row says the run is in flight and the run file holds no record of it; the row is shown as error until
   * the user clears it. Never persisted. */
  templateRunError?: "invalid-template-run" | "template-runs-pending-review" | "template-run-not-found";
  /** Where the row's template run stands, told by the host from the run file and its own state. resuming: a restart left the run and
   * the host has not taken it over yet. Never persisted; a value a board row carries is dropped. */
  templateRunState?: "running" | "awaiting_review" | "awaiting_retry" | "attempts_exhausted" | "resuming";
  /** The current run's stage that ended as a reported failure, with the model's masked reason, for the board row. Never persisted. */
  reportedFailure?: { stageId: string; what: string };
  /** Host-issued snapshot revision for conditional lifecycle mutations; never persisted. */
  mutationRevision?: string;
  status_resolved: WorkItemStatusResolved;
  /** Present with a pending plan approval: the item changed after the plan was made, so approve is refused (plan_stale). Judged in main. */
  planStale?: boolean;
}

export interface WorkItemCreateInput {
  templateId?: string;
  title: string;
  detail?: string;
  /** Omit → defaults to "medium". */
  priority?: WorkItemPriority;
  /** ISO-8601 deadline. Omit → no deadline. */
  due_at?: string;
  /** Initial stored status. Omit → "planned". */
  status?: WorkItemStatusStored;
  projectRoot?: string;
  projectName?: string;
}

/** Require at least one patch field; null clears detail or due_at. */
export interface WorkItemUpdateInput {
  title?: string;
  detail?: string | null;
  due_at?: string | null;
  priority?: WorkItemPriority;
}

export interface WorkItemListFilter {
  /** Match against `status_resolved` (so `"overdue"` is selectable). */
  status?: WorkItemStatusResolved;
  priority?: WorkItemPriority;
  due_before?: string;
  projectRoot?: string;
  /** Include legacy items without projectRoot when filtering by projectRoot. */
  includeUnscoped?: boolean;
  limit?: number;
}

// Discriminated outcomes let callers branch without parsing exception messages.

/** A row of the board file that does not validate, shown only as a placeholder with a delete. `position`: its place among those rows;
 * `hash`: the sha-256 of its JSON. Both name it to that delete, which removes nothing else. */
export type WorkItemUnreadableRow = { id?: number; position: number; hash: string };

/** An entry of the run file that does not read as a run, shown only as a placeholder with a discard. `position`: its index among the
 * file's runs; `hash`: the sha-256 of its JSON; `itemId`: the row it names, when that reads as an id. */
export type WorkItemUnreadableRun = { itemId?: number; position: number; hash: string };

/** What a board delete names: a listed row by the revision its card showed (with its id), or, with a null id, an entry of the board
 * file that does not validate or an entry of the run file that does not read as a run. */
export type WorkItemDeleteTarget =
  | { revision: string }
  | { invalidRow: { position: number; hash: string } }
  | { runRecord: { position: number; hash: string } };

/** Why a guard refused a work-board file write; nothing was written. Each has its text under `reasonCodes.`. The duplicate-key codes
 * stand for a file that holds a key twice in one object: no write goes over it until it is fixed by hand, and a run file such as that
 * is not read either. */
export type WorkBoardRefusalCode =
  | "work-board-run-id-held" | "work-board-runs-unreadable" | "work-board-legacy-copy-unfinished" | "work-board-unread" | "work-board-write-failed"
  | "work-board-duplicate-key" | "workflow-runs-duplicate-key" | "work-board-backup-conflict" | "work-board-backup-failed";

/** A delete of an entry of the board or run file; `itemId` when a board entry has a usable id. `work-board-row-changed`: the entry at
 * that place is no longer the one named, and nothing was deleted; `template-runs-too-large`: the run file left would be past its read
 * limit, and nothing was discarded; `work-board-run-owner-unknown`: the run record names no start whose project can be read, and it
 * was not discarded. */
export type WorkBoardEntryDeleteResult =
  | { status: "deleted"; itemId?: number }
  | { status: "not_found" }
  | { status: "invalid"; reason: "work-board-row-changed" | "template-runs-too-large" | "work-board-run-owner-unknown" | "work-board-run-owner-unread" | WorkBoardRefusalCode };

export type WorkItemListResult =
  // unreadableRows: one entry per row of the board file that does not validate, with its id when it has one; they are kept in the file
  // and are not listed. unreadableRuns: one per entry of the run file that does not read as a run. writesRefused: the board file as
  // last read holds a key twice, so every write of it is refused until it is fixed by hand; or, once per unreadable episode, a write was
  // refused because the run file cannot be read, and it still cannot (`work-board-runs-unreadable`). The rows are listed as they read.
  | { status: "ok"; items: WorkItemResolved[]; unreadableRows?: WorkItemUnreadableRow[]; unreadableRuns?: WorkItemUnreadableRun[]; writesRefused?: "work-board-duplicate-key" | "work-board-runs-unreadable" }
  | { status: "invalid"; reason: string };

export type WorkItemCreateResult =
  | { status: "created"; itemId: number; item: WorkItemResolved }
  | { status: "invalid"; reason: string };

export type WorkItemGetResult =
  | { status: "found"; itemId: number; item: WorkItemResolved }
  | { status: "not_found"; itemId: number };

export type WorkItemUpdateResult =
  | { status: "updated"; itemId: number; item: WorkItemResolved }
  | { status: "not_found"; itemId: number }
  | { status: "invalid"; itemId: number; reason: string };

export type WorkItemTransitionResult =
  | {
      status: "transitioned";
      itemId: number;
      to: WorkItemStatusStored;
      item: WorkItemResolved;
    }
  | { status: "not_found"; itemId: number }
  | { status: "invalid"; itemId: number; reason: string };

export type WorkItemCompleteResult =
  | { status: "completed"; itemId: number; item: WorkItemResolved }
  | { status: "not_found"; itemId: number }
  | { status: "invalid"; itemId: number; reason: string };

export type WorkItemReopenResult =
  | { status: "reopened"; itemId: number; item: WorkItemResolved }
  | { status: "not_found"; itemId: number }
  | { status: "invalid"; itemId: number; reason: string };

export type WorkItemDeleteResult =
  // runId: the run the deleted row named.
  | { status: "deleted"; itemId: number; reason?: string; runId?: string }
  | { status: "not_found"; itemId: number }
  | { status: "invalid"; itemId: number; reason: string };

// The reporter returns ok or empty; IPC adds error when model work throws.

export type WorkBoardReportKind = "daily" | "weekly";

export type WorkBoardReportResult =
  | { status: "ok"; kind: WorkBoardReportKind; period: string; markdown: string }
  | { status: "empty"; kind: WorkBoardReportKind; period: string; reason: string }
  | { status: "error"; kind: WorkBoardReportKind; reason: string };

// Briefings file reviewable proposals, never committed work items from unreviewed model output.

export type WorkBoardBriefingKind = "daily" | "weekly";

/** Reserve the dotted host ID so no installed plugin can impersonate briefing provenance. */
export const BRIEFING_PROPOSAL_SOURCE_ID = "ave.briefing";

export const BRIEFING_PROPOSAL_SOURCE_LABEL = "Briefing";

export const BRIEFING_PROPOSAL_KINDS: Record<WorkBoardBriefingKind, string> = {
  daily: "daily-briefing",
  weekly: "weekly-briefing",
};

/** Return proposal IDs for change-event fan-out; refreshed duplicates update existing cards rather than adding another. */
export type WorkBoardBriefingResult =
  | {
      status: "ok";
      kind: WorkBoardBriefingKind;
      filed: string[];
      refreshed: string[];
    }
  | { status: "empty"; kind: WorkBoardBriefingKind; reason: string }
  | { status: "error"; kind: WorkBoardBriefingKind; reason: string };

export interface WorkItemChangedEventPayload {
  /** Absent for an entry of the board file without a usable id. */
  itemId?: number;
  change:
    | "created"
    | "updated"
    | "transitioned"
    | "completed"
    | "reopened"
    | "removed";
  changedAt: string;
}

/** Transient progress is distinct from persisted mutations; planning/executing carry text, denied/error carry reasons, and done means output persisted. */
/** Engine and session lists share item-origin composition; briefing prefixes must never resolve to item origins. */
const WORK_BOARD_ORIGIN_PREFIX = "work-board:";

export function workBoardOriginSessionId(itemId: number): string {
  return `${WORK_BOARD_ORIGIN_PREFIX}${itemId}`;
}

export function parseWorkBoardOriginSessionId(origin: unknown): number | null {
  if (typeof origin !== "string" || !origin.startsWith(WORK_BOARD_ORIGIN_PREFIX)) return null;
  const rest = origin.slice(WORK_BOARD_ORIGIN_PREFIX.length);
  if (!/^[1-9][0-9]{0,15}$/.test(rest)) return null;
  const id = Number(rest);
  return Number.isSafeInteger(id) ? id : null;
}

type WorkBoardRunPhase =
  | "planning"
  | "awaiting_approval"
  | "executing"
  | "denied"
  | "done"
  | "error"
  | "cancelled";

/** Template runs: a stage waits at its gate, passed, or failed. Never the run's own phase, which stays `executing` until the run settles. */
export type WorkBoardStagePhase = "stage_gate" | "stage_passed" | "stage_failed";

/** Where a running work item's tool approval is answered (owner decision 2026-11-04). `chat`: the board marks the card and links to the run's
 * chat, where the normal approval card decides. `dialog`: the window's approval dialog over the board. Display location only: the same
 * request is decided once, through the same gate, in either place. */
export type WorkBoardToolApprovalSurface = "chat" | "dialog";

export interface WorkBoardSettings {
  toolApprovalSurface: WorkBoardToolApprovalSurface;
}

export function isWorkBoardToolApprovalSurface(value: unknown): value is WorkBoardToolApprovalSurface {
  return value === "chat" || value === "dialog";
}

/** One tool call inside a child turn, as the board shows it. The host derives it from the child's DLP-masked transcript: `label` is a
 * short one-line target (a file name, the head of a command, a host and path), never the call's input. */
export interface WorkBoardRunToolStep {
  toolUseId: string;
  name: string;
  kind: "read" | "write" | "shell" | "web" | "other";
  /** At most {@link WORK_BOARD_TOOL_LABEL_MAX} characters on one line; absent when the call names no target. */
  label?: string;
  status: "running" | "done" | "error" | "cancelled";
  /** 1-based turn of the phase's child the step belongs to. */
  turn: number;
  /** Epoch milliseconds the step started, while the child reports it. */
  startedAt?: number;
  durationMs?: number;
}

export const WORK_BOARD_TOOL_LABEL_MAX = 80;
/** Most tool steps one progress event carries: the latest ones of the phase. */
export const WORK_BOARD_TOOL_STEPS_MAX = 40;

/** What became of a queued steer. `delivered` names the turn of the execute child that received it; `dropped` means the child's turn ended
 * (or the join limit was reached) before a round boundary took it, so the child never saw it. */
export type WorkBoardSteerAck =
  | { messageId: string; status: "delivered"; turn: number }
  | { messageId: string; status: "dropped"; reason: GuidanceDropReason };

/** Transcript lines live at sessions/<itemId>/<runId>.jsonl and accumulate the run conversation. */
export interface RunTranscriptEvent {
  ts: string;
  phase: WorkBoardRunPhase;
  kind: "turn" | "plan" | "output" | "decision" | "error" | "tool";
  turn?: number;
  text?: string;
  message?: string;
  /** `kind: "tool"`: a finished tool step, written once when it leaves `running`. */
  tool?: WorkBoardRunToolStep;
}

/** Max run-history entries kept per item (oldest evicted from the index; the on-disk transcripts themselves are never deleted). */
export const RUN_HISTORY_CAP = 20;

/** Keep prior run transcript pointers on rerun instead of discarding history. */
interface WorkItemRunHistoryEntry {
  runId: string;
  startedAt: string;
  endedAt?: string;
  status: WorkItemRunStatus;
  plan?: string;
  outputPreview?: string;
}

export interface WorkBoardRunEvent {
  itemId: number;
  phase: WorkBoardRunPhase | WorkBoardStagePhase;
  /** 1-based child-agent turn number (planning / executing phases). */
  turn?: number;
  text?: string;
  /** Failure, denial or a coded run notice. */
  message?: string;
  /** The phase child's session id: set on the `planning` / `executing` event fired when that phase's child links (before its first round) and on
   * the terminal `done` event. */
  runSessionId?: string;
  /** The descendant session linked to this stage for approval routing. */
  subAgentSessionId?: string;
  /** The phase's current tool steps (latest {@link WORK_BOARD_TOOL_STEPS_MAX}), sent whenever one starts or changes status. Such an event
   * carries no `turn` and is not a phase entry. */
  tools?: WorkBoardRunToolStep[];
  /** A queued steer's outcome. Such an event reports nothing else: it may arrive after the run settled (a dropped steer), so its `phase`
   * is `executing` by construction and must not be read as the run's phase. */
  steer?: WorkBoardSteerAck;
  /** Template runs: the stage (and its attempt) the event is about. */
  stageId?: string;
  attempt?: number;
  /** Snapshot and stage-session activity projections. Neither instructs or authorizes the engine. */
  workflowRun?: WorkflowRunView;
  stageActivity?: WorkflowStageActivityUpdate;
  seedFailures?: WorktreeSeedFailure[];
  /** How the stage's pass condition was judged, when reported by the scheduler. */
  judgedBy?: NonNullable<WorkItemStageRun["gate"]>["judgedBy"];
  /** Template runs: the run-authority code that refused the start or ended the run, with the tool it names when it names one. */
  reasonCode?: string;
  reasonTool?: EnvelopeToolRef;
  at: string;
}

/** IPC forwards the engine event unchanged; this renderer-safe alias must remain the same wire shape. */
export type RunProgressEventPayload = WorkBoardRunEvent;

export interface WorkBoardRunFailure {
  itemId: number;
  reason: string;
  at: string;
}

/** A terminal run result. Evidence is delivered to the window bound to the item's project. */
export interface WorkItemRunResult {
  /** awaiting_approval: planning finished and the plan waits for the user's decision; the run resumes through decide-plan. */
  status: "completed" | "awaiting_approval" | "denied" | "not_found" | "error" | "already_running" | "cancelled";
  output?: string;
  plan?: string;
  runSessionId?: string;
  /** already_running reports the concurrent run without spawning another child. */
  reason?: string;
  /** Template runs: the run-authority code that refused the start or ended the run, with the tool it names when it names one. */
  reasonCode?: string;
  reasonTool?: EnvelopeToolRef;
}

/** The user's decision at a stage's gate, bound to the run, the attempt and the hash of the output they saw; the output itself is never sent. */
/** What `Create and run` sends beside the item id: the tuple the card showed and, when the card showed one, its project. Main resolves
 * the project against the workspace registry and mints the run source; this is never one. */
export interface TemplateRunRequest {
  templateId: string;
  version: number;
  graphHash: string;
  projectRoot?: string;
}

export interface StageRetryInput {
  runId: string;
  stageId: string;
  attempt: number;
}

export interface StageOutputRetryInput extends StageRetryInput {
  outputId: string;
  outputHash: string;
}
export type StageOutputRetryResult = { ok: true } | { ok: false; reason: StageRunRefusal | "output_mismatch" | "push-retry-forbidden" | "user-gesture-required" | "requested-output-card-unavailable" | "output-retry-effect-unknown" };
export type StageOutputRetryIpcResult = StageOutputRetryResult | { ok: false; reason: "invalid-input" | StageStoreRefusal };

export interface StageGateDecideInput {
  runId: string;
  stageId: string;
  attempt: number;
  resultHash: string;
  /** Required when the stage run carries requested outputs; binds their approval. */
  outputHash?: string;
  decision: WorkPlanDecision;
  note?: string;
}
/** A store's refusal of a write behind a stage decision or retry, by its code. */
type StageStoreRefusal = WorkBoardRefusalCode | "invalid-template-run";
/** Decision refusals are snake_case. One with text shows reasonCodes.<the refusal with "-" for "_">, as run reason codes do. */
type StageGateRefusal = "not_found" | "not_pending" | "run_mismatch" | "run_end_unconfirmed" | "runs_not_adopted" | "attempt_mismatch" | "result_mismatch" | "output_mismatch" | "attempts_exhausted"
  | "note_required" | "note_too_long" | "note_invalid" | "version_missing" | "graph_mismatch" | "user-gesture-required" | "requested-output-card-unavailable" | "remote-controller-authority-revoked";
export type StageGateDecideResult = { ok: true; status: Exclude<WorkPlanApprovalStatus, "pending"> } | { ok: false; reason: StageGateRefusal };
export type StageGateDecideIpcResult =
  | { ok: true; status: Exclude<WorkPlanApprovalStatus, "pending">; redactedCount?: number }
  | { ok: false; reason: StageGateRefusal | "user-gesture-required" | "invalid-input" | StageStoreRefusal };

/** The user's decision on a join that could not be collected, bound to the conflict they saw. */
export interface StageJoinDecideInput { runId: string; joinId: string; conflictHash: string; generation: number; decision: "retry_merge" | "reject" }
/** run_end_unconfirmed: the run's end is not yet written to the run file. runs_not_adopted: the runs a restart left are not taken over
 * yet. Both are shown by their reasonCodes text. */
type StageRunRefusal = "not_found" | "run_mismatch" | "run_end_unconfirmed" | "runs_not_adopted" | "not_pending" | "version_missing" | "graph_mismatch";
export type StageJoinDecideResult = { ok: true } | { ok: false; reason: StageRunRefusal | "conflict_mismatch" | "remote-controller-authority-revoked" };
export type OpenJoinResult = StageJoinDecideResult | { ok: false; reason: "join-folder-unavailable" };
export type OpenJoinIpcResult = OpenJoinResult | { ok: false; reason: "user-gesture-required" | "user-keyboard-required" | "invalid-input" | StageStoreRefusal };
export type StageJoinDecideIpcResult = StageJoinDecideResult | { ok: false; reason: "user-gesture-required" | "user-keyboard-required" | "invalid-input" | StageStoreRefusal };
/** Retry of a failed stage, or continuing a run that has only ready stages after a restart. not_idle: a child of the run is still live. */
export type StageRetryResult = { ok: true } | { ok: false; reason: StageRunRefusal | "attempts_exhausted" | "not_idle" };
export type StageRetryIpcResult = StageRetryResult | { ok: false; reason: "user-gesture-required" | "user-keyboard-required" | "invalid-input" | StageStoreRefusal };

/** Steering a running execution (permission-decision-tree.md S→T): accepted means queued for the execute child's next round boundary,
 * not delivered; a steer still queued when the child's turn ends is dropped and recorded only in the audit.
 * not-executing covers every phase but a linked execute child, planning and plan approval included. The other reasons are the runner's
 * live-delivery refusals; nothing is stored for later. */
type WorkBoardSteerRefusal =
  | "not-executing"
  | "unknown-recipient"
  | "invalid-message"
  | "message-too-long"
  | "recipient-unavailable"
  | "pending-cap";

/** `ok: true` means queued for the child's next round boundary, not delivered; the outcome arrives later as a progress event whose
 * `steer.messageId` is this `messageId`. */
export type WorkBoardSteerResult = { ok: true; messageId: string } | { ok: false; reason: WorkBoardSteerRefusal };

/** Stopping a running execution; not-running means the runner had already let go of the child (it was finishing). */
export type WorkBoardCancelResult = { ok: true } | { ok: false; reason: "not-executing" | "not-running" };

/** Refusals the IPC boundary makes before the engine is asked: no consumed local keyboard gesture (never downgraded), or no such item. */
type WorkBoardControlRequestRefusal = "user-gesture-required" | "not-found";

/** `redactedCount` reports outgoing PII redaction applied to the text before it reached the child, like a chat send's notice. */
export type WorkBoardSteerIpcResult =
  | { ok: false; error: "invalid-template-run" }
  | { ok: true; messageId: string; redactedCount?: number }
  | {
      ok: false;
      reason:
        | WorkBoardSteerRefusal
        | WorkBoardControlRequestRefusal
        | "empty-text"
        | "file-reference-while-running"
        | "file-reference-invalid";
    };

export type WorkBoardCancelIpcResult =
  | { ok: false; error: "invalid-template-run" }
  | WorkBoardCancelResult
  | { ok: false; reason: WorkBoardControlRequestRefusal };

// Host briefing proposals expire separately from user-owned work items; acceptance uses the ordinary plan/approve/execute flow.

/** Supporting evidence shown as plain text under a proposal. */
export interface WorkProposalEvidence {
  label: string;
  detail: string;
}

/** A blocker and an optional way to resolve it. */
export interface WorkProposalBlocker {
  reason: string;
  resolution?: string;
}

/** Machine-authored text remains untrusted; taskBrief is instruction text for the approved run. */
export interface WorkProposalUntrustedText {
  title: string;
  summary: string;
  state: string;
  evidence: WorkProposalEvidence[];
  blockers: WorkProposalBlocker[];
  taskBrief: string;
}

/** Text and scheduling hints filed by the host briefing engine. */
export interface WorkProposalInput {
  kind: string;
  /** Stable identity for the condition within its source. */
  key: string;
  title: string;
  summary: string;
  state: string;
  evidence?: WorkProposalEvidence[];
  blockers?: WorkProposalBlocker[];
  taskBrief: string;
  priority?: "high" | "medium" | "low";
  dueAt?: string;
  /** Host-clamped to one hour through fourteen days; seven days when omitted. */
  ttlMs?: number;
}

/** Persisted proposal identity and timestamps are assigned by the host. */
export interface WorkProposal extends WorkProposalUntrustedText {
  id: string;
  kind: string;
  key: string;
  /** Persisted source identity; retained for existing proposal records. */
  pluginId: string;
  pluginLabel: string;
  priority: "high" | "medium" | "low";
  dueAt?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  dismissedAt?: string;
  acceptedItemId?: number;
}

/** Longest a declared kind id may be, and the shape it must take. */
export const PROPOSAL_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** Most evidence rows one proposal may carry. */
export const MAX_PROPOSAL_EVIDENCE = 6;
/** Most blocker rows one proposal may carry. */
export const MAX_PROPOSAL_BLOCKERS = 4;
/** Hard cap on stored proposals. */
export const MAX_PROPOSALS = 64;

export const PROPOSAL_KEY_MAX = 200;
export const PROPOSAL_TITLE_MAX = 120;
export const PROPOSAL_SUMMARY_MAX = 200;
export const PROPOSAL_STATE_MAX = 400;
/** Cap on one evidence / blocker line. */
export const PROPOSAL_LINE_MAX = 200;
export const PROPOSAL_TASK_BRIEF_MAX = 2000;

/** Shortest a proposal may ask to live. */
export const PROPOSAL_TTL_MIN_MS = 60 * 60 * 1000;
/** Longest a proposal may ask to live — 14 days. */
export const PROPOSAL_TTL_MAX_MS = 14 * 24 * 60 * 60 * 1000;
/** What an unstated `ttlMs` means — 7 days. */
export const PROPOSAL_TTL_DEFAULT_MS = 7 * 24 * 60 * 60 * 1000;

export type WorkProposalListResult =
  | { status: "ok"; proposals: WorkProposal[] }
  | { status: "invalid"; reason: string };

export type WorkProposalAcceptResult =
  | { status: "accepted"; itemId: number; item: WorkItemResolved }
  | { status: "not_found"; proposalId: string }
  | { status: "invalid"; reason: string };

export type WorkProposalDismissResult =
  | { status: "dismissed"; proposalId: string }
  | { status: "not_found"; proposalId: string };
