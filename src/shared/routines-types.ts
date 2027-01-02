import { isRecord } from "./is-record.js";
import type { EnvelopeToolRef } from "./workflow-template-types.js";

/** Shared routine contracts must remain renderer-safe; the main store re-exports them without pulling filesystem modules into renderer bundles. */

/** Bound the number of stored routine records, including spent and dismissed routines. */
export const MAX_PERSISTED_ROUTINES = 50;

/** A routine's record keeps its settled runs for this long, and at most `MAX_ROUTINE_RUNS` of them (the store trims on append);
 * a reader counting runs since a time knows its count is a floor once that time is past what the record can still hold. */
export const ROUTINE_RUN_RETENTION_MS = 35 * 24 * 60 * 60 * 1000;
export const MAX_ROUTINE_RUNS = 500;

/** The most occurrences a projection lists per routine over its range (a one-minute interval over a month would otherwise produce
 * tens of thousands): a routine listed this many times has more past its last listed one. */
export const MAX_OCCURRENCES_PER_ROUTINE = 200;

/** Pending and recurring session routines have a tighter cap because each fire starts a model loop and can incur cost. */
export const MAX_LLM_SESSION_ROUTINES = 10;

/** Bound source identity at both the scheduling tool and store to prevent persisted-file bloat. */
export const MAX_ROUTINE_SOURCE_LENGTH = 140;

export type RoutineExecution = "llm-session" | "notification-only" | "template-run";

type TemplateRoutineSkip =
  | { code: "run-unsettled" }
  | { code: "attachment-replaced" }
  | { code: "outward-effect-tool" | "tool-effect-unknown"; tool: EnvelopeToolRef };

/** A fire whose every tool call the host refused did none of its work, whatever the model then said. */
export const ROUTINE_TOOL_CALLS_BLOCKED = "routine-tool-calls-blocked";
/** A fire the host stopped because one of its calls needed an approval and no one was there to give it. */
export const ROUTINE_APPROVAL_NEEDED = "routine-approval-needed";
/** The recorded failures that wait on the user (an approval or an allow rule), not on a retry: the routine needs you. */
const ROUTINE_NEEDS_YOU_FAILURES: readonly string[] = [ROUTINE_TOOL_CALLS_BLOCKED, ROUTINE_APPROVAL_NEEDED];

/** A failure the user settles (an approval or an allow rule) rather than a run that broke: shown as needing you, not as red. */
export function routineFailureNeedsYou(failure: RoutineFailure): boolean {
  return failure.kind === "error" && ROUTINE_NEEDS_YOU_FAILURES.includes(failure.reason);
}

/** Bound a persisted failure reason so a long provider error cannot bloat routines.json. */
export const MAX_ROUTINE_FAILURE_REASON_LENGTH = 500;

/**
 * The latest fire whose run did not complete. `error`: the run threw; `reason` is the masked, home-redacted, bounded message.
 * `shutdown-timeout`: a shutdown routine was cut off at quit; the renderer words it. A later successful run of a newer fire clears it;
 * acknowledging that same fire's result marks it seen.
 */
export type RoutineFailure =
  & {
    /** lastFiredAt of the failed occurrence; outcomes and acknowledgements for any other fire are ignored. */
    firedAt: string;
    /** When the failure was recorded. */
    at: string;
    acknowledgedAt?: string;
  }
  & ({ kind: "error"; reason: string } | { kind: "shutdown-timeout" });

/** How one fire's run ended, as reported to the store. */
export type RoutineRunOutcome = { ok: true } | { ok: false; kind: "error"; reason: string } | { ok: false; kind: "shutdown-timeout" } | { ok: false; kind: "template-skipped"; skip: TemplateRoutineSkip };

/** Missing plugin scope means deny-all; inherit must be explicit and snapshots active plugins at fire time. */
type RoutinePluginScope =
  | { mode: "deny-all" }
  | { mode: "allow"; ids: string[] }
  | { mode: "inherit" };

/** Never copy allowed plugin IDs into forcedPluginIds: allowed plugins may be inactive, while forced plugins must activate. */
export interface RoutineScope {
  pluginIds: RoutinePluginScope;
  forcedPluginIds: string[];
  directories: string[];
}

export type RepeatKind =
  | "none"
  | "daily"
  | "weekly"
  | "monthly"
  | "interval"
  | "cron";

export type RoutineRepeat =
  | { kind: "none" }
  | { kind: "daily" }
  | { kind: "weekly" }
  | { kind: "monthly" }
  | { kind: "interval"; intervalMs: number }
  | { kind: "cron"; expression: string };

export interface RoutineSchedule {
  /** ISO timestamp for the first (or one-time) fire. */
  at?: string;
  repeat?: RoutineRepeat;
}

export interface RoutineRecord {
  id: string;
  trigger: "shutdown" | "schedule";
  schedule?: RoutineSchedule;
  execution: RoutineExecution;
  /** Projected from the active attachment. The template store owns the pin. */
  attachmentId?: string;
  /** Projected schedule-list state, independent of the last fire. */
  templateAttention?: "attachment-missing" | "attachment-unavailable" | "scope-changed" | "needs-new-version";
  /** Projected from an unfinished chat deletion, independent of the last run. */
  chatDeletionStatus?: "finalizing" | "failed";
  /** Latest scheduled-template skip, persisted with its reason. */
  lastTemplateSkip?: TemplateRoutineSkip;
  /** System prompt injected when execution === "llm-session". */
  prePrompt?: string;
  /** Host receipt for the exact prompt typed in the local routine editor. */
  skillMemoryOwnerPromptDigest?: string;
  /** Digest of the task text as the person last saved it in Ave's window. It opens the addresses of this computer that the text holds. */
  personPromptDigest?: string;
  title?: string;
  /** Shown as OS notification title when execution === "notification-only". */
  notificationTitle?: string;
  /** Shown as OS notification body when execution === "notification-only". */
  notificationBody?: string;
  /** Missing scope normalizes to deny-all; the store rejects non-canonical scope fields. */
  scope?: RoutineScope;
  createdAt: string;
  lastFiredAt?: string;
  /** Whether a fire consumed the current one-shot slot. */
  oneShotSlotConsumed?: boolean;
  /** When this one-shot was recorded as missed (ISO timestamp). */
  missedAt?: string;
  /** Settled fires, including connected-chat turns without a dedicated session. Older records have no history. */
  runs?: RoutineRun[];
  /** Latest scheduled occurrence skipped: every named plugin was absent, or the connected chat was busy with another turn. */
  lastSkippedReason?: "plugins-missing" | "chat-busy";
  /** UTC minute of a skipped cron occurrence; distinct from a completed fire. */
  lastSkippedMinuteUTC?: string;
  /** Installed registry ids are checked independently of runtime load state. */
  needsAttention?: { missingPluginIds: string[] };
  /** If this differs from lastFiredAt, rehydrate the unseen result card on next launch. */
  lastResultAcknowledgedAt?: string;
  /** Persisted run failure; the scheduler only logged failures before, so a restart lost them. */
  lastFailure?: RoutineFailure;
  /** Clear on fire and set only after session creation; result rehydration must not guess a session by date. */
  lastRoutineSessionId?: string;
  dismissedAt?: string;
  /** Persist the UTC-minute dedup key so restart cannot fire the same cron occurrence again. */
  lastFiredMinuteUTC?: string;
  /** Origin doubles as idempotency identity; suggestions use suggestion:<pluginId>:<intent>, and manual creation leaves it unset. */
  source?: string;
  /** The project the schedule panel lists this item under. Items stored before projects existed have none and show in every project. */
  projectRoot?: string;
  /** The person's switch: runs may change, delete and move restorable files in `projectRoot` without a question. Absent means off. */
  changesProjectFiles?: true;
  /** Who added it. Records stored before this field have none. */
  createdBy?: RoutineActor;
  /** Pause is reversible, unlike dismissedAt: a paused item is never due and does not catch up when resumed. */
  pausedAt?: string;
  pausedBy?: RoutineActor | "schedule-breaker";
  /** When the item was last resumed. */
  resumedAt?: string;
  /** 대화에 연결: the chat a run enters as a turn instead of opening a new chat. Only an LLM item on a schedule has one. */
  targetSessionId?: string;
  /** Set when the connected chat was deleted (대화 없음). The item never runs until the user relinks it, unlinks it to run in a new
   * chat, or deletes it; there is no silent switch to a new chat. */
  orphanedAt?: string;
}

export type RoutineActor = "user" | "agent";

/** A user edit from the schedule panel. `title: null` clears the title; a schedule replaces the whole schedule. */
export interface RoutineEditPatch {
  title?: string | null;
  prePrompt?: string;
  notificationTitle?: string;
  notificationBody?: string;
  schedule?: RoutineSchedule;
  /** A chat to connect (or relink) to; null unlinks, so runs open a new chat again. */
  targetSessionId?: string | null;
  /** The files switch: the person's own answer, never an agent's. */
  changesProjectFiles?: boolean;
}

/** One projected future fire for the schedule grids. */
export interface RoutineOccurrence {
  routineId: string;
  at: string;
  status: "scheduled" | "paused" | "missed" | "orphaned";
}

/** One past fire for the schedule grids; `failed` when the item's lastFailure names this fire. */
export interface RoutineRunMetrics {
  startedAt: string;
  durationMs: number;
  /** Same turn usage as the transcript badge; absent when the provider supplied no usage. */
  tokens?: { input: number; output: number; total: number };
}

type RoutineSkipReason = { code: "chat-busy" | "plugins-missing" } | TemplateRoutineSkip;

export type RoutineRun = {
  routineId: string;
  firedAt: string;
  metrics?: RoutineRunMetrics;
  sessionId?: string;
  /** Chat linked at fire time. Older rows may lack a recorded owner. */
  owningChatId?: string | null;
}
  & ({ status: "done" } | { status: "failed"; reason?: string } | { status: "skipped"; reason: RoutineSkipReason });

/**
 * How a settled run reads on every surface: a fire stopped for an approval or an allow rule (`routineFailureNeedsYou`) needs the
 * user rather than having broken. Display only: the record keeps `failed`, and the classification is the one the 확인 필요 stack,
 * the project home, the board's schedule cards and the chat chip all read.
 */
export type RoutineRunDisplay = "done" | "failed" | "needs-you" | "skipped";

export function routineRunDisplay(run: RoutineRun): RoutineRunDisplay {
  return run.status === "failed" && run.reason !== undefined && ROUTINE_NEEDS_YOU_FAILURES.includes(run.reason) ? "needs-you" : run.status;
}

export function scheduleRunKey(routineId: string, firedAt: string): string {
  return `schedule-run:${routineId}:${firedAt}`;
}

export interface ScheduleRunRecord
 {
  kind: "schedule-run";
  id: string;
  title: string;
  recordedAt: number;
  run: RoutineRun;
}

/** Merge by recording time while retaining transcript order and contiguous tool results. */
export function mergeScheduleRunRecords<T, S extends ScheduleRunRecord, R>(
  messages: readonly T[],
  records: readonly S[],
  project: (record: S) => R,
): (T | R)[] {
  const rows: (T | R)[] = [];
  let next = 0;
  let record = records.at(next);
  for (const message of messages) {
    const meta = isRecord(message) && message.role !== "tool_result" && isRecord(message.meta) ? message.meta : undefined;
    const at = meta?.requestOnly === true ? Infinity : meta?.createdAt;
    while (record && typeof at === "number" && record.recordedAt < at) {
      rows.push(project(record));
      record = records.at(++next);
    }
    rows.push(message);
  }
  return rows.concat(records.slice(next).map(project));
}

export type RoutineOccurrencesResult

 =
  | { ok: true; occurrences: RoutineOccurrence[]; runs: RoutineRun[]; running: Array<{ routineId: string; firedAt: string }> }
  | { ok: false; error: string };

export interface AddRoutineInput {
  trigger: "shutdown" | "schedule";
  schedule?: RoutineSchedule;
  execution: RoutineExecution;
  prePrompt?: string;
  title?: string;
  notificationTitle?: string;
  notificationBody?: string;
  /** Omitted scope defaults to deny-all with empty forced plugins and directories; inheritance requires explicit opt-in. */
  scope?: RoutineScope;
  source?: string;
  /** Required on every new item; only records stored before projects existed have none. */
  projectRoot: string;
  /** The renderer path always records "user"; the routine_schedule tool records "agent". */
  createdBy: RoutineActor;
  /** The person's answer to the files switch. An agent's own input never sets it. */
  changesProjectFiles?: boolean;
  /** 대화에 연결 (optional): the chat each run enters. */
  targetSessionId?: string;
}

/** Allow-list renderer payload fields; spreading the record could expose prePrompt and other private data. */
export interface RoutineFiredPayload {
  id: string;
  trigger: "shutdown" | "schedule";
  execution: RoutineExecution;
  firedAt: string;
  title: string;
  summary: string;
  routineSessionId?: string;
}

/** Invalid plugin IDs block execution; retain the stored routine unchanged until user removal. */
export interface InvalidRoutine {
  id: string;
  field: string;
  value: string;
  reason: "invalid-plugin-id";
}

export interface RoutineListResult {
  running?: Array<{ routineId: string; firedAt: string }>;
  routines: RoutineRecord[];
  invalid: InvalidRoutine[];
}

export type ScheduleChatRecordsResult =
  | { ok: true; records: ScheduleRunRecord[]; runnableRoutineIds: string[] }
  | { ok: false; error: string };

/** Whether a schedule add requests the host-resolved calling chat. */
export function requestsScheduleChatLink(execution: unknown, connectToThisChat: unknown): boolean {
  return execution === "llm-session" && (connectToThisChat === undefined || connectToThisChat === true);
}
