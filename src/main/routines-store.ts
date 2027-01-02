// Serialize read-modify-write operations within this process only; the scheduler owns timers and dispatch.
import { withLocalityDecision } from "../shared/local-path-io.js";
import { conversationDeleteCore } from "./conversation-delete-core.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SHA256_HEX, sha256Hex } from "../lib/hex-digest-equal.js";
import { ownAddressesIn } from "../shared/typed-own-address.js";
import { isValidStoredRun, validTemplateSkip } from "../routines/run-shape.js";
import { isValidCronExpression } from "../routines/cron-evaluator.js";
import { DamagedStoreError, readStoredJson, reportRoutineReadFailure, writeAuthorityFileAtomicAtPath } from "./storage/feature-namespace.js";
import { createLogger } from "../lib/logger.js";
import { canonicalizePathForMatch, caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { errorMessage } from "../shared/error-message.js";
import { isRecord, isStringArray } from "../shared/is-record.js";
import { isValidPluginId } from "../plugins/public-contract.js";
import { advanceRepeatAt, hasUnrecordedPausedOneShotMiss, isOneShot, isOneShotSlotConsumed, isOneShotSpent, isRoutineScheduleShape, recordScheduleMiss, recordScheduleResume, scheduleIdentity } from "../routines/schedule-advance.js";
import { projectRootEquals } from "../shared/project-identity.js";
import { assertHostDecisionProof, type HostDecisionProof } from "./workflow-template-decision.js";
import type { ScheduleAttachment, TemplateScope, WorkflowTemplate } from "../shared/workflow-template-types.js";
import { isTemplateId, attachmentScopeMatches, WorkflowTemplateError } from "../work-board/template-graph.js";
import { createDlpSafeUuid } from "../shared/dlp-safe-id.js";
import { isValidSessionId } from "../shared/session-id.js";
import { nextScheduleState, SCHEDULE_BREAKER_THRESHOLD, type ScheduledRunOutcome } from "../work-board/workflow/schedule-breaker.js";
const log = createLogger("ave");

// Re-export from shared so callers that import from routines-store continue to work unchanged, while the renderer imports from shared/ (no Node built-ins).
export {
  MAX_PERSISTED_ROUTINES,
  MAX_LLM_SESSION_ROUTINES,
  MAX_ROUTINE_SOURCE_LENGTH,
  MAX_ROUTINE_FAILURE_REASON_LENGTH,
  type RoutineExecution,
  type RoutineRepeat,
  type RoutineSchedule,
  type RoutineRecord,
  type AddRoutineInput,
} from "../shared/routines-types.js";

import { MAX_ROUTINE_FAILURE_REASON_LENGTH, MAX_ROUTINE_RUNS, ROUTINE_RUN_RETENTION_MS } from "../shared/routines-types.js";
import { maskSensitiveData } from "../shared/dlp.js";
import { redactHomePathsInText } from "../audit/dlp-filter.js";
import type {
  RoutineActor,
  RoutineEditPatch,
  RoutineSchedule,
  RoutineFailure,
  RoutineRunOutcome,
  RoutineRunMetrics,
  RoutineRun,
  InvalidRoutine,
  RoutineListResult,
  RoutineRecord,
  RoutineScope,
  AddRoutineInput,
} from "../shared/routines-types.js";
import { MAX_PERSISTED_ROUTINES, MAX_LLM_SESSION_ROUTINES, MAX_ROUTINE_SOURCE_LENGTH, scheduleRunKey } from "../shared/routines-types.js";
import { openFeatureNamespace } from "./storage/feature-namespace.js";
import { withInProcessFileQueue } from "../lib/with-file-lock.js";
import { sleep } from "../shared/abortable-deadline.js";
import { ChangeSignal } from "../lib/change-signal.js";
import type { MemoryManager } from "../memory/memory-manager.js";

// Routine validation bounds. The store validates every routine it persists; the `routine_schedule` tool validates the same fields before it calls the
// store, and imports these so the two cannot disagree about a limit.

// Maximum allowed distance into the future for schedule.at (parity with RemindersStore).
export const MAX_FUTURE_OFFSET_MS = 5 * 365.25 * 24 * 60 * 60 * 1000;

// Maximum cron expression length (prevents regex DoS).
export const MAX_CRON_EXPR_LENGTH = 256;

// Minimum interval in ms (1 minute — prevents sub-minute polling spam).
export const MIN_INTERVAL_MS = 60_000;

// Same bound as session metadata's projectRoot.
const MAX_PROJECT_ROOT_LENGTH = 2_048;

function isActor(value: unknown): value is RoutineActor {
  return value === "user" || value === "agent";
}

export function isRoutineTrigger(value: unknown): value is RoutineRecord["trigger"] {
  return value === "schedule" || value === "shutdown";
}

export function isRoutineExecution(value: unknown): value is RoutineRecord["execution"] {
  return value === "llm-session" || value === "notification-only" || value === "template-run";
}

// The plugin-id-bearing fields of one stored routine, by field path.
function storedRoutinePluginIds(record: Record<string, unknown>): Array<[string, unknown[]]> {
  const fields: Array<[string, unknown[]]> = [];
  const attention = record.needsAttention;
  if (attention && typeof attention === "object" && Array.isArray((attention as Record<string, unknown>).missingPluginIds)) {
    fields.push(["needsAttention.missingPluginIds", (attention as Record<string, unknown>).missingPluginIds as unknown[]]);
  }
  const scope = record.scope;
  if (scope && typeof scope === "object") {
    const { pluginIds, forcedPluginIds } = scope as Record<string, unknown>;
    if (pluginIds && typeof pluginIds === "object" && Array.isArray((pluginIds as Record<string, unknown>).ids)) {
      fields.push(["scope.pluginIds.ids", (pluginIds as Record<string, unknown>).ids as unknown[]]);
    }
    if (Array.isArray(forcedPluginIds)) fields.push(["scope.forcedPluginIds", forcedPluginIds]);
  }
  return fields;
}

// The first stored plugin id of `record` the plugin contract rejects, or null. Such a routine was written by a build with a looser grammar: it is held
// back (never run, never rewritten) and reported, not dropped, so one legacy record cannot hide the others or vanish from disk.
function invalidStoredRoutine(record: unknown): StoredInvalidRoutine | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const routine = record as Record<string, unknown>;
  for (const [field, ids] of storedRoutinePluginIds(routine)) {
    for (const id of ids) {
      if (typeof id === "string" && !isValidPluginId(id)) {
        return { id: String(routine.id), field, value: id, reason: "invalid-plugin-id", raw: record };
      }
    }
  }
  return null;
}
// Validate a record loaded from disk. Rejects tampered / corrupted entries so a single bad record cannot infect the scheduler tick.
function isValidRecord(r: unknown): r is StoredRoutine {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  if (typeof x.id !== "string" || x.id.length > 128) return false;
  if (!isRoutineTrigger(x.trigger) || !isRoutineExecution(x.execution)) return false;
  if (x.pendingTemplateProjectRoot !== undefined && (x.execution !== "template-run" ||
    (x.pendingTemplateProjectRoot !== null && (typeof x.pendingTemplateProjectRoot !== "string" ||
      x.pendingTemplateProjectRoot.length === 0 || x.pendingTemplateProjectRoot.length > MAX_PROJECT_ROOT_LENGTH)))) return false;
  if (x.attachmentId !== undefined || x.templateAttention !== undefined || x.chatDeletionStatus !== undefined) return false;
  if (x.execution === "template-run" && (x.trigger !== "schedule" || !x.schedule || !isTemplateId(x.id))) return false;
  if (x.lastTemplateSkip !== undefined && (x.execution !== "template-run" || !validTemplateSkip(x.lastTemplateSkip))) return false;
  if (x.lastFiredMinuteUTC !== undefined && typeof x.lastFiredMinuteUTC !== "string") return false;
  if (x.lastFiredAt !== undefined && typeof x.lastFiredAt !== "string") return false;
  if (x.oneShotSlotConsumed !== undefined && typeof x.oneShotSlotConsumed !== "boolean") return false;
  if (x.missedAt !== undefined) {
    if (typeof x.missedAt !== "string") return false;
    const missedAt = Date.parse(x.missedAt);
    if (!Number.isFinite(missedAt) || new Date(missedAt).toISOString() !== x.missedAt) return false;
  }
  if (x.lastSkippedReason !== undefined && x.lastSkippedReason !== "plugins-missing" && x.lastSkippedReason !== "chat-busy") return false;
  if (x.lastSkippedMinuteUTC !== undefined && typeof x.lastSkippedMinuteUTC !== "string") return false;
  if (x.needsAttention !== undefined) {
    if (!x.needsAttention || typeof x.needsAttention !== "object" || Array.isArray(x.needsAttention)) return false;
    const ids = (x.needsAttention as Record<string, unknown>).missingPluginIds;
    if (!isStringArray(ids) || ids.length === 0 || ids.some((id) => !isValidPluginId(id))) return false;
  }
  if (x.lastResultAcknowledgedAt !== undefined && typeof x.lastResultAcknowledgedAt !== "string") return false;
  if (x.lastRoutineSessionId !== undefined && typeof x.lastRoutineSessionId !== "string") return false;
  if (x.lastFailure !== undefined && !isValidRoutineFailure(x.lastFailure)) return false;
  if (x.dismissedAt !== undefined && typeof x.dismissedAt !== "string") return false;
  if (x.source !== undefined && (typeof x.source !== "string" || x.source.length > MAX_ROUTINE_SOURCE_LENGTH)) return false;
  if (x.scope !== undefined && !isValidRoutineScope(x.scope)) return false;
  if (x.projectRoot !== undefined && (typeof x.projectRoot !== "string" || x.projectRoot.length === 0 || x.projectRoot.length > MAX_PROJECT_ROOT_LENGTH)) return false;
  if (x.createdBy !== undefined && !isActor(x.createdBy)) return false;
  if (x.changesProjectFiles !== undefined && (x.changesProjectFiles !== true || !canChangeProjectFiles(x.trigger, x.execution))) return false;
  if (x.skillMemoryOwnerPromptDigest !== undefined && (typeof x.skillMemoryOwnerPromptDigest !== "string" || !SHA256_HEX.test(x.skillMemoryOwnerPromptDigest))) return false;
  if (x.personPromptDigest !== undefined && (typeof x.personPromptDigest !== "string" || !SHA256_HEX.test(x.personPromptDigest))) return false;
  if (x.pausedAt !== undefined && typeof x.pausedAt !== "string") return false;
  if ((x.pausedAt === undefined) !== (x.pausedBy === undefined)
    || (x.pausedBy !== undefined && !isActor(x.pausedBy) && !(x.execution === "template-run" && x.pausedBy === "schedule-breaker"))) return false;
  if (x.scheduleBreaker !== undefined) {
    const breaker = x.scheduleBreaker;
    if (x.execution !== "template-run" || !isRecord(breaker) || typeof breaker.consecutiveBad !== "number"
      || !Number.isInteger(breaker.consecutiveBad) || breaker.consecutiveBad < 0 || breaker.consecutiveBad > SCHEDULE_BREAKER_THRESHOLD
      || typeof breaker.firedAt !== "string" || !Number.isFinite(Date.parse(breaker.firedAt))) return false;
  }
  if (x.resumedAt !== undefined && typeof x.resumedAt !== "string") return false;
  for (const field of ["title", "prePrompt", "notificationTitle", "notificationBody"] as const) {
    if (x[field] !== undefined && typeof x[field] !== "string") return false;
  }
  if (x.schedule !== undefined && !isRoutineScheduleShape(x.schedule)) return false;
  if (x.targetSessionId !== undefined && !canConnect(x.targetSessionId, x.trigger, x.execution)) return false;
  if (x.pendingChatId !== undefined && (!canConnect(x.pendingChatId, x.trigger, x.execution)
    || (x.targetSessionId !== undefined && x.pendingChatId !== x.targetSessionId))) return false;
  if (x.orphanedAt !== undefined && (typeof x.orphanedAt !== "string" || x.targetSessionId === undefined)) return false;
  return true;
}

// A notification runs no turn, and a quit-time run is no schedule.
function canChangeProjectFiles(trigger: unknown, execution: unknown): boolean {
  return trigger === "schedule" && (execution === "llm-session" || execution === "template-run");
}

// Only an LLM item on a schedule can enter a chat: a notification has no turn, and a quit-time run has no one to read it.
function canConnect(targetSessionId: unknown, trigger: unknown, execution: unknown): boolean {
  return isValidSessionId(targetSessionId) && trigger === "schedule" && execution === "llm-session";
}

function isValidRoutineFailure(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const failure = value as Record<string, unknown>;
  const kindValid = failure.kind === "shutdown-timeout"
    ? failure.reason === undefined
    : failure.kind === "error"
      && typeof failure.reason === "string"
      && failure.reason.length <= MAX_ROUTINE_FAILURE_REASON_LENGTH;
  return kindValid
    && typeof failure.firedAt === "string"
    && typeof failure.at === "string"
    && (failure.acknowledgedAt === undefined || typeof failure.acknowledgedAt === "string");
}

/** Error text from a run is stored and broadcast: mask secrets and PII and redact home paths first, then bound it. */
export function sanitizeRoutineFailureReason(raw: string): string {
  return redactHomePathsInText(maskSensitiveData(raw).masked).slice(0, MAX_ROUTINE_FAILURE_REASON_LENGTH);
}

// lastFailure is a derived attention field. An unreadable one is dropped with a warning so the user's routine itself still loads.
function repairStoredFailure(record: unknown): void {
  if (!record || typeof record !== "object" || Array.isArray(record)) return;
  const routine = record as Record<string, unknown>;
  if (routine.lastFailure === undefined || isValidRoutineFailure(routine.lastFailure)) return;
  log.warn("[routines-store] dropping an unreadable lastFailure on routine %s; the routine itself is kept", String(routine.id));
  delete routine.lastFailure;
}

function isValidRoutinePluginScope(value: unknown): value is RoutineScope["pluginIds"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const scope = value as Record<string, unknown>;
  if (scope.mode === "deny-all" || scope.mode === "inherit") {
    return true;
  }
  return scope.mode === "allow" && isStringArray(scope.ids);
}

export function isValidRoutineScope(value: unknown): value is RoutineScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const scope = value as Record<string, unknown>;
  return (
    isValidRoutinePluginScope(scope.pluginIds) &&
    isStringArray(scope.forcedPluginIds) &&
    isStringArray(scope.directories)
  );
}

function isCanonicalRecord(r: unknown): r is StoredRoutine {
  if (!isValidRecord(r)) return false;
  if ("allowedPlugins" in r) {
    log.warn(
      "[routines-store] rejecting non-canonical routine record with allowedPlugins (id=%s)",
      r.id,
    );
    return false;
  }
  return true;
}

function validateScheduleAt(at: string): { ok: true } | { ok: false; error: string } {
  const ts = Date.parse(at);
  if (Number.isNaN(ts)) return { ok: false, error: "invalid-date" };
  const offset = ts - Date.now();
  if (offset > MAX_FUTURE_OFFSET_MS) {
    return { ok: false, error: "future-too-far" };
  }
  // Past timestamps are allowed — past-due routines fire immediately on next poll.
  return { ok: true };
}

// An invalid routine plus the exact stored value it is carried through writes with.
interface StoredInvalidRoutine extends InvalidRoutine {
  readonly raw: unknown;
}

interface StoredRoutine extends RoutineRecord {
  pendingChatId?: string;
  /** Keep both routes searchable while the attachment write and routine write settle. */
  pendingTemplateProjectRoot?: string | null;
  scheduleBreaker?: { consecutiveBad: number; firedAt: string };
}

const MAX_CHAT_DELETION_ATTEMPTS = 3;
const CHAT_DELETION_RETRY_DELAY_MS = 50;

type ChatDeletion = {
  recoveryAttempts?: number;
  chatId: string;
  scheduleIds: string[];
} & ({ choice: "keep" } | { choice: "delete"; deleteScheduleIds: string[] });

function isScheduleIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

function isChatDeletion(value: unknown): value is ChatDeletion {
  if (!isRecord(value) || !isValidSessionId(value.chatId) || !isScheduleIdList(value.scheduleIds)) return false;
  const { recoveryAttempts } = value;
  if (recoveryAttempts !== undefined && (typeof recoveryAttempts !== "number"
    || !Number.isInteger(recoveryAttempts) || recoveryAttempts < 1 || recoveryAttempts > MAX_CHAT_DELETION_ATTEMPTS)) return false;
  const affected = new Set(value.scheduleIds);
  return value.choice === "keep" || (value.choice === "delete" && isScheduleIdList(value.deleteScheduleIds)
    && value.deleteScheduleIds.every((id) => affected.has(id)));
}

function isAttachedToChat(routine: StoredRoutine, chatId: string): boolean {
  return routine.targetSessionId === chatId || routine.pendingChatId === chatId;
}

interface RoutinesFile {
  version: 2;
  routines: StoredRoutine[];
  // Held-back records, written back unchanged after the valid ones.
  invalid: StoredInvalidRoutine[];
  pendingChatDeliveries: RoutineChatDelivery[];
  pendingChatDeletions: ChatDeletion[];
}

const LLM_ROUTINE_CAP_ERROR =
  `RoutinesStore: LLM session routine cap reached (${MAX_LLM_SESSION_ROUTINES}); dismiss or remove a pending or recurring LLM routine first`;

function isLiveLlmRoutine(routine: RoutineRecord, nowMs: number): boolean {
  return routine.execution === "llm-session" && !routine.dismissedAt
    && (routine.trigger !== "schedule" || !isOneShotSpent(routine, nowMs));
}

function admitLiveLlmRoutine(routines: readonly RoutineRecord[], nowMs: number, excludeId?: string): void {
  if (routines.filter((routine) => routine.id !== excludeId && isLiveLlmRoutine(routine, nowMs)).length >= MAX_LLM_SESSION_ROUTINES) {
    throw new Error(LLM_ROUTINE_CAP_ERROR);
  }
}

export interface RoutineChatDelivery {
  title: string;
  run: RoutineRun & { owningChatId: string };
}

function isRoutineChatDelivery(value: unknown): value is RoutineChatDelivery {
  return isRecord(value) && typeof value.title === "string" && isRecord(value.run)
    && isValidSessionId(value.run.owningChatId) && isValidStoredRun(value.run, value.run.routineId);
}

function queueChatDelivery(file: RoutinesFile, run: RoutineRun, title: string): void {
  const { owningChatId } = run;
  if (!isValidSessionId(owningChatId)) throw new Error("Invalid routine delivery chat");
  const key = scheduleRunKey(run.routineId, run.firedAt);
  if (!file.pendingChatDeliveries.some(({ run }) => scheduleRunKey(run.routineId, run.firedAt) === key)) {
    file.pendingChatDeliveries.push({ title, run: { ...run, owningChatId } });
  }
}
// Consolidated under ~/.ave/routine/ namespace (single directory for all routine data). Resolved through the feature-namespace helper so the
// `~/.ave/<feature>/` location stays the single source of truth.
const defaultPath = (): string => join(openFeatureNamespace("routine", undefined, { role: "authority" }).dir, "routines.json");

/** The addresses of this computer in a task text that the person saved as it stands. */
export function savedOwnAddressesOf({ prePrompt, personPromptDigest }: RoutineRecord): string[] {
  return prePrompt && personPromptDigest === sha256Hex(prePrompt) ? ownAddressesIn(prePrompt) : [];
}

export function hasCurrentSkillMemoryRoutineEvidence(
  routine: RoutineRecord, digest: string | undefined, projectRoot: string,
): boolean {
  // The routine directory is denied to agent writes. The home trust manifest also covers this file.
  return digest !== undefined && routine.createdBy === "user" && !routine.source && !routine.pausedAt
    && !!routine.projectRoot && projectRootEquals(routine.projectRoot, projectRoot)
    && !!routine.prePrompt && routine.skillMemoryOwnerPromptDigest === digest && sha256Hex(routine.prePrompt) === digest;
}

function workspaceRootKey(root: string): string | null {
  try {
    const key = caseFoldForMatch(canonicalizePathForMatch(root)).replace(/\/+$/g, "");
    return key || "/";
  } catch {
    return null;
  }
}

function isWorkspaceKeyAtOrBelow(rootKey: string, candidate: string): boolean {
  return candidate === rootKey || (rootKey === "/"
    ? candidate.startsWith("/")
    : candidate.startsWith(`${rootKey}/`));
}

function isDirectoryAtOrBelow(rootKey: string, directory: string): boolean {
  const candidate = workspaceRootKey(directory);
  if (!candidate) return false;
  return isWorkspaceKeyAtOrBelow(rootKey, candidate);
}

export function routineRunFromOutcome(id: string, firedAt: string, outcome: RoutineRunOutcome, metrics?: RoutineRunMetrics, sessionId?: string, owningChatId: string | null = null): RoutineRun {
  const run: RoutineRun = {
    routineId: id, firedAt, owningChatId,
    ...(outcome.ok ? { status: "done" as const }
      : outcome.kind === "template-skipped" ? { status: "skipped" as const, reason: outcome.skip }
      : { status: "failed" as const, ...(outcome.kind === "error" ? { reason: sanitizeRoutineFailureReason(outcome.reason) } : {}) }),
    ...(metrics !== undefined ? { metrics } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
  if (!isValidStoredRun(run, id)) throw new Error("Invalid routine run outcome");
  return run;
}

function appendRoutineRun(record: RoutineRecord, run: RoutineRun): void {
  const cutoff = Date.now() - ROUTINE_RUN_RETENTION_MS;
  record.runs = [...(record.runs ?? []).filter((previous) => previous.firedAt !== run.firedAt), structuredClone(run)]
    .filter((entry) => Date.parse(entry.firedAt) >= cutoff)
    .sort((a, b) => a.firedAt.localeCompare(b.firedAt))
    .slice(-MAX_ROUTINE_RUNS);
}

function applyRunOutcome(r: StoredRoutine, run: RoutineRun, outcome: RoutineRunOutcome): boolean {
  const { firedAt } = run;
  if (outcome.ok === false && outcome.kind === "template-skipped" && r.execution !== "template-run") {
    throw new Error("Invalid template routine skip");
  }
  appendRoutineRun(r, run);
  if (r.lastFiredAt !== firedAt) return true;
  if (r.targetSessionId) delete r.pendingChatId;
  if (outcome.ok) {
    delete r.lastFailure;
    return true;
  }
  if (outcome.kind === "template-skipped") {
    r.lastTemplateSkip = outcome.skip;
    return true;
  }
  const at = new Date().toISOString();
  const failure: RoutineFailure = outcome.kind === "error"
    ? { kind: "error", firedAt, at, reason: sanitizeRoutineFailureReason(outcome.reason) }
    : { kind: "shutdown-timeout", firedAt, at };
  r.lastFailure = failure;
  const repeat = r.schedule?.repeat;
  if (r.trigger === "schedule" && (!repeat || repeat.kind === "none") && r.dismissedAt === r.lastFiredAt) delete r.dismissedAt;
  return true;
}

function interruptedScheduleChatFire(routine: StoredRoutine): string | undefined {
  const firedAt = routine.lastFiredAt;
  if (routine.pendingChatId && firedAt && !routine.runs?.some((run) => run.firedAt === firedAt)) return firedAt;
  return undefined;
}

const INTERRUPTED_SCHEDULE_CHAT = { ok: false, kind: "error", reason: "Schedule conversation setup was interrupted" } as const;

function finishChatDeletion(file: RoutinesFile, deletion: ChatDeletion): void {
  const { chatId } = deletion;
  const removeIds = new Set(deletion.choice === "delete" ? deletion.deleteScheduleIds : []);
  file.routines = file.routines.filter((routine) => {
    if (!isAttachedToChat(routine, chatId)) return true;
    if (removeIds.has(routine.id)) return false;
    const firedAt = interruptedScheduleChatFire(routine);
    if (firedAt) {
      const run = routineRunFromOutcome(routine.id, firedAt, INTERRUPTED_SCHEDULE_CHAT);
      applyRunOutcome(routine, run, INTERRUPTED_SCHEDULE_CHAT);
    }
    delete routine.targetSessionId;
    delete routine.pendingChatId;
    delete routine.orphanedAt;
    return true;
  });
  file.pendingChatDeliveries = file.pendingChatDeliveries.filter(({ run }) => run.owningChatId !== chatId);
}

function isAttachedToDeletingChat(file: RoutinesFile, routine: StoredRoutine): boolean {
  return file.pendingChatDeletions.some(({ chatId }) => isAttachedToChat(routine, chatId));
}

function emptyRoutinesFile(): RoutinesFile {
  return { version: 2, routines: [], invalid: [], pendingChatDeliveries: [], pendingChatDeletions: [] };
}

function isRoutinesFile(raw: unknown): boolean {
  if (!isRecord(raw) || raw.version !== 2 || !Array.isArray(raw.routines)) return false;
  const { pendingChatDeliveries, pendingChatDeletions } = raw;
  if (pendingChatDeliveries !== undefined
    && (!Array.isArray(pendingChatDeliveries) || !pendingChatDeliveries.every(isRoutineChatDelivery))) return false;
  return pendingChatDeletions === undefined || (Array.isArray(pendingChatDeletions)
    && pendingChatDeletions.every(isChatDeletion)
    && new Set(pendingChatDeletions.map(({ chatId }) => chatId)).size === pendingChatDeletions.length);
}

function readRoutinesFile(filePath: string): Promise<RoutinesFile> {
  return readStoredJson(filePath, emptyRoutinesFile, (parsed) => {
    const file = parsed as RoutinesFile;
    const routines: StoredRoutine[] = [];
    const invalid: StoredInvalidRoutine[] = [];
    for (const record of file.routines as unknown[]) {
      if (isRecord(record) && record.runs !== undefined) {
        if (Array.isArray(record.runs)) {
          record.runs = record.runs.filter((run, index) => {
            if (isValidStoredRun(run, record.id)) return true;
            log.warn("Rejected invalid run row %d for routine %s", index, record.id);
            return false;
          });
        } else {
          log.warn("Rejected invalid run history for routine %s", record.id);
          delete record.runs;
        }
      }
      repairStoredFailure(record);
      const held = invalidStoredRoutine(record);
      if (held) invalid.push(held);
      // Filter out tampered/corrupted or non-canonical records so a single bad entry cannot cause the scheduler tick to throw and stall all routines.
      else if (isCanonicalRecord(record)) routines.push(record);
    }
    const { pendingChatDeliveries = [], pendingChatDeletions = [] } = file;
    return { version: 2, routines, invalid, pendingChatDeliveries, pendingChatDeletions };
  }, { authority: true, policy: "block", blockedNotice: "routines", validate: isRoutinesFile });
}

async function writeFileAtomic(filePath: string, data: RoutinesFile): Promise<void> {
  // Delegates the 0o700-dir / 0o600-file / tmpfile+rename contract to the feature-namespace SOT helper. The injectable `filePath` (tests pass a temp path)
  // is preserved — the helper enforces the permission boundary on whatever parent directory the path resolves to.
  const stored = {
    version: data.version, routines: [...data.routines, ...data.invalid.map((held) => held.raw)],
    ...(data.pendingChatDeliveries.length > 0 ? { pendingChatDeliveries: data.pendingChatDeliveries } : {}),
    ...(data.pendingChatDeletions.length > 0 ? { pendingChatDeletions: data.pendingChatDeletions } : {}),
  };
  await writeAuthorityFileAtomicAtPath(filePath, `${JSON.stringify(stored, null, 2)}\n`);
}

// Deep clone a RoutineRecord to prevent callers from mutating shared cache refs.
function cloneRecord({ pendingTemplateProjectRoot: _pendingProject, scheduleBreaker: _scheduleBreaker, pendingChatId: _pendingChatId, ...r }: StoredRoutine): RoutineRecord {
  return {
    ...r,
    ...(r.runs ? { runs: structuredClone(r.runs) } : {}),
    ...(r.lastTemplateSkip ? { lastTemplateSkip: structuredClone(r.lastTemplateSkip) } : {}),
    needsAttention: r.needsAttention
      ? { missingPluginIds: [...r.needsAttention.missingPluginIds] }
      : undefined,
    lastFailure: r.lastFailure ? { ...r.lastFailure } : undefined,
    schedule: r.schedule
      ? {
          ...r.schedule,
          repeat: r.schedule.repeat ? { ...r.schedule.repeat } : undefined,
        }
      : undefined,
    scope: r.scope
      ? {
          pluginIds:
            r.scope.pluginIds.mode === "allow"
              ? { mode: "allow", ids: [...r.scope.pluginIds.ids] }
              : { ...r.scope.pluginIds },
          forcedPluginIds: [...r.scope.forcedPluginIds],
          directories: [...r.scope.directories],
        }
      : undefined,
  };
}

/** The scope directories a routine keeps once `root` is removed, sparing separately registered descendant roots; null for an unreadable root. */
function routineScopeRetention(
  root: string,
  preserveRoots: readonly string[] = [],
): ((directories: readonly string[]) => string[]) | null {
  const rootKey = workspaceRootKey(root);
  if (!rootKey) return null;
  const preservedRootKeys = preserveRoots
    .map(workspaceRootKey)
    .filter((key): key is string =>
      key !== null
      && key !== rootKey
      && isWorkspaceKeyAtOrBelow(rootKey, key),
    );
  if (process.platform !== "win32") {
    return (directories) => directories.filter((directory) => {
      if (!isDirectoryAtOrBelow(rootKey, directory)) return true;
      return preservedRootKeys.some(
        (preservedRootKey) => isDirectoryAtOrBelow(preservedRootKey, directory),
      );
    });
  }
  return (directories) => directories.filter((directory) => {
    const key = workspaceRootKey(directory);
    if (!key || !isWorkspaceKeyAtOrBelow(rootKey, key)) return true;
    return preservedRootKeys.some((preservedRootKey) => isWorkspaceKeyAtOrBelow(preservedRootKey, key));
  });
}

export class AttachedTemplateRoutineError extends Error {
  readonly code = "detach-template-schedule-first";

  constructor() {
    super("Detach the schedule from its template first.");
  }
}

type TemplateRoutineInput = Omit<AddRoutineInput, "execution" | "projectRoot"> & {
  execution: "template-run";
  projectRoot?: string;
};

export interface TemplateRoutineFire {
  routine: RoutineRecord;
  attachment: { id: string } | { reason: "attachment-missing" | "attachment-unavailable" };
}

interface TemplateAttachmentReader {
  listByRoutine(id: string): Promise<ScheduleAttachment[]>;
  listActiveScheduleAttachments(scheduleIds: ReadonlySet<string>): Promise<ReadonlyMap<string, { attachment: ScheduleAttachment; template: WorkflowTemplate; needsNewVersion: boolean }>>;
}

export interface RoutineFireOptions {
  scheduled?: boolean;
  expectedChatId?: string;
  manualMinuteUTC?: string;
}

export class RoutinesStore {
  private cache: StoredRoutine[] = [];
  private invalidCache: StoredInvalidRoutine[] = [];
  private pendingChatDeliveries: RoutineChatDelivery[] = [];
  private pendingChatDeletions: ChatDeletion[] = [];
  private readonly deletionDisplay = new Map<string, { disconnected: boolean; status: NonNullable<RoutineRecord["chatDeletionStatus"]> }>();
  private loaded = false;
  private readonly filePath: string;
  private templateAttachments?: TemplateAttachmentReader;

  bindTemplateAttachments(store: TemplateAttachmentReader): void {
    this.templateAttachments = store;
  }

  /** The same schedule queue orders starts, reattachments, detach and plain removal. */
  withTemplateSchedule<T>(id: string, work: (remove: () => Promise<boolean>) => Promise<T>): Promise<T> {
    return withInProcessFileQueue(join(`${this.filePath}.schedules`, `schedule-${encodeURIComponent(id)}`), () => work(() => this.removeLocked(id)));
  }

  // Fires after every successful write so projections (the work-approvals list) re-read instead of polling.
  readonly changed = new ChangeSignal((err) => log.warn("[routines-store] change listener threw: %s", (err as Error).message));

  constructor(
    filePath: string = defaultPath(),
    private readonly isChatDeleted?: (id: string) => boolean,
    private readonly hasChatTranscript?: (id: string) => boolean,
  ) {
    this.filePath = filePath;
  }

  // The cache is refreshed before the signal so a listener that re-reads synchronously sees the write.
  private async persist(file: RoutinesFile, notify = true): Promise<void> {
    await writeFileAtomic(this.filePath, file);
    this.accept(file);
    if (notify) this.changed.emit();
  }

  private accept(file: RoutinesFile): void {
    this.cache = file.routines;
    this.invalidCache = file.invalid;
    this.pendingChatDeliveries = file.pendingChatDeliveries;
    this.pendingChatDeletions = file.pendingChatDeletions;
    this.loaded = true;
  }

  private async read(): Promise<RoutinesFile> {
    try {
      return await readRoutinesFile(this.filePath);
    } catch (error) {
      // Keep the last display and deletion guards, never dispatch or grant from them.
      this.loaded = false;
      if (!(error instanceof DamagedStoreError)) reportRoutineReadFailure();
      throw error;
    }
  }

  async load(): Promise<void> {
    const file = await this.read();
    this.accept(file);
    for (const held of file.invalid) {
      log.warn(
        "[routines-store] holding back routine %s: %s %s is not a valid plugin id",
        held.id,
        held.field,
        JSON.stringify(held.value),
      );
    }
  }

  // The poll's queued miss observation normally refreshes the store. Only
  // wait for that queue after a failed read, never on the healthy path.
  async reloadIfNeeded(): Promise<void> {
    if (this.loaded) return;
    await withInProcessFileQueue(this.filePath, async () => {
      if (!this.loaded) await this.load();
    });
  }

  private getDeletionDisplay(routine: StoredRoutine) {
    return (routine.targetSessionId && this.deletionDisplay.get(routine.targetSessionId))
      || (routine.pendingChatId && this.deletionDisplay.get(routine.pendingChatId));
  }

  private displayRecord = (routine: StoredRoutine): RoutineRecord => {
    const record = cloneRecord(routine);
    const deletion = this.getDeletionDisplay(routine);
    if (deletion) {
      record.chatDeletionStatus = deletion.status;
      if (deletion.disconnected) {
        delete record.targetSessionId;
        delete record.orphanedAt;
      }
    }
    return record;
  };

  isChatDeletionPending(chatId: string): boolean {
    return this.pendingChatDeletions.some((deletion) => deletion.chatId === chatId);
  }

  private assertChatLinkable(file: RoutinesFile, chatId: string): void {
    if (file.pendingChatDeletions.some((entry) => entry.chatId === chatId) || this.isChatDeleted?.(chatId)
      || this.hasChatTranscript?.(chatId) === false) throw new Error("chat-not-found");
  }

  async pruneChatDeletionMarkers(prune: (referencedIds: ReadonlySet<string>) => void | Promise<void>): Promise<void> {
    try {
      await withInProcessFileQueue(this.filePath, async () => {
        const file = await this.read();
        const referencedIds = new Set(file.pendingChatDeletions.map(({ chatId }) => chatId));
        for (const routine of [...file.routines, ...file.invalid.map(({ raw }) => raw)]) {
          if (!isRecord(routine)) continue;
          if (isValidSessionId(routine.targetSessionId)) referencedIds.add(routine.targetSessionId);
          if (isValidSessionId(routine.pendingChatId)) referencedIds.add(routine.pendingChatId);
        }
        for (const { run } of file.pendingChatDeliveries) {
          referencedIds.add(run.owningChatId);
          if (run.sessionId) referencedIds.add(run.sessionId);
        }
        await prune(referencedIds);
      });
    } catch (error) {
      log.warn("Conversation deletion markers could not be pruned: %s", errorMessage(error));
    }
  }

  listPendingChatDeliveries(): RoutineChatDelivery[] {
    if (!this.loaded) return [];
    return structuredClone(this.pendingChatDeliveries.filter(({ run }) => !this.isChatDeletionPending(run.owningChatId)));
  }

  async acknowledgeChatDelivery(id: string, firedAt: string): Promise<void> {
    await withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const index = file.pendingChatDeliveries.findIndex(({ run }) => run.routineId === id && run.firedAt === firedAt);
      if (index === -1) return;
      file.pendingChatDeliveries.splice(index, 1);
      await this.persist(file, false);
    });
  }

  // With a project, only that project's items and the unscoped ones stored before projects existed. The filter is for display only;
  // it is not an authorization boundary.
  list(filter?: { projectRoot?: string }): RoutineRecord[] {
    // Scheduled skill memory also consults this list as authorization evidence.
    if (!this.loaded) return [];
    return this.cache.filter((r) => inProject(r, filter?.projectRoot)).map(this.displayRecord);
  }

  /** The live switch of one item, a one-shot that is running its last fire included. It holds only for the project it was given for. */
  changesProjectFiles(id: string, projectRoot: string): boolean {
    return this.loaded && this.cache.some((r) => r.id === id && r.changesProjectFiles === true && r.projectRoot === projectRoot);
  }

  // Active routines = not dismissed.
  listActive(filter?: { projectRoot?: string }): RoutineRecord[] {
    return this.loaded ? this.displayActive(filter) : [];
  }

  private displayActive(filter?: { projectRoot?: string }): RoutineRecord[] {
    return this.cache.filter((r) => !r.dismissedAt && inProject(r, filter?.projectRoot)).map(this.displayRecord);
  }

  // Stored routines held back because they name a plugin id the contract rejects.
  listInvalid(): InvalidRoutine[] {
    return this.invalidCache.map(({ id, field, value, reason }) => ({ id, field, value, reason }));
  }

  // What the routine list shows: the active routines and the invalid ones to repair.
  listForDisplay(filter?: { projectRoot?: string }): RoutineListResult {
    return { routines: this.displayActive(filter), invalid: this.listInvalid() };
  }

  async listScheduleDisplay(filter?: { projectRoot?: string }, options?: { includeDismissed?: boolean; includeCompletedConnected?: boolean }): Promise<RoutineListResult> {
    const projectRoot = filter?.projectRoot;
    const candidates = this.cache.filter(routine =>
      (inProject(routine, projectRoot) || (routine.pendingTemplateProjectRoot !== undefined &&
        inProject({ projectRoot: routine.pendingTemplateProjectRoot ?? undefined }, projectRoot)))
      && (options?.includeDismissed || !routine.dismissedAt || (options?.includeCompletedConnected && routine.targetSessionId)
        || this.getDeletionDisplay(routine)));
    const templateIds = new Set(candidates.filter(routine => routine.execution === "template-run").map(routine => routine.id));
    if (templateIds.size === 0) return { routines: candidates.map(this.displayRecord), invalid: this.listInvalid() };

    const reader = this.requireTemplateAttachments();
    let attachments: Awaited<ReturnType<TemplateAttachmentReader["listActiveScheduleAttachments"]>>;
    try {
      attachments = await reader.listActiveScheduleAttachments(templateIds);
    } catch (error) {
      log.warn("schedule attachments could not be read: %s", errorMessage(error));
      return {
        routines: candidates.filter(routine => inProject(routine, projectRoot)).map(routine => ({
          ...this.displayRecord(routine), ...(routine.execution === "template-run" ? { templateAttention: "attachment-unavailable" as const } : {}),
        })),
        invalid: this.listInvalid(),
      };
    }
    const routines = candidates.map(this.displayRecord).map((routine): RoutineRecord => {
      if (routine.execution !== "template-run") return routine;
      const active = attachments.get(routine.id);
      if (!active) return { ...routine, templateAttention: "attachment-missing" };
      const { attachment, template, needsNewVersion } = active;
      const scope = attachmentScopeMatches(attachment, template);
      const templateAttention = !scope.ok ? scope.code : needsNewVersion ? "needs-new-version" : undefined;
      const { projectRoot: _originalProject, ...record } = routine;
      return {
        ...record, attachmentId: attachment.id, ...(templateAttention && { templateAttention }),
        ...(attachment.approvedScope.kind === "project" ? { projectRoot: attachment.approvedScope.projectRoot } : {}),
      };
    });
    return { routines: routines.filter(routine => inProject(routine, filter?.projectRoot)), invalid: this.listInvalid() };
  }

  /** Called while the schedule queue is held. Until the attachment commits, its previous scope still owns display. */
  async writeTemplateAttachment(id: string, scope: TemplateScope, writeAttachment: () => Promise<ScheduleAttachment>, changesProjectFiles = false): Promise<ScheduleAttachment> {
    await this.reloadIfNeeded();
    const routine = this.cache.find(entry => entry.id === id && entry.execution === "template-run");
    if (!routine) throw new WorkflowTemplateError("routine-not-found");
    const target = scope.kind === "project" ? scope.projectRoot : null;
    const previous = routine.pendingTemplateProjectRoot === undefined
      ? routine.projectRoot
      : await this.getActiveTemplateAttachment(id).then(attachment =>
        attachment ? attachment.approvedScope.kind === "project" ? attachment.approvedScope.projectRoot : undefined : routine.projectRoot);
    // The switch belongs to the version and project just approved: an earlier one ends first, so a failure leaves it off.
    const grants = changesProjectFiles && target !== null;
    if ((previous ?? null) === target && routine.pendingTemplateProjectRoot === undefined && !grants && !routine.changesProjectFiles) return writeAttachment();

    const staged = await this.mutate(id, entry => {
      if (previous === undefined) delete entry.projectRoot;
      else entry.projectRoot = previous;
      entry.pendingTemplateProjectRoot = target;
      delete entry.changesProjectFiles;
      return true;
    });
    if (!staged) throw new WorkflowTemplateError("routine-not-found");
    let committed = false;
    try {
      const attachment = await writeAttachment();
      committed = true;
      return attachment;
    } finally {
      try {
        await this.mutate(id, entry => {
          if (committed) {
            if (target === null) delete entry.projectRoot;
            else entry.projectRoot = target;
            if (grants) entry.changesProjectFiles = true;
          }
          delete entry.pendingTemplateProjectRoot;
          return true;
        });
      } catch (error) {
        // The persisted two-project route still finds the item after a restart. Its attachment selects the visible project.
        log.warn("template schedule project could not be finalized (id=%s): %s", id, errorMessage(error));
      }
    }
  }

  async getActiveTemplateAttachment(id: string): Promise<ScheduleAttachment | undefined> {
    return (await this.requireTemplateAttachments().listByRoutine(id)).find(attachment => attachment.detachedAt === undefined);
  }

  private requireTemplateAttachments(): TemplateAttachmentReader {
    if (!this.templateAttachments) throw new Error("Template attachment store unavailable");
    return this.templateAttachments;
  }

  async add(input: AddRoutineInput | TemplateRoutineInput, proof?: HostDecisionProof, ownerTypedPrompt?: true): Promise<RoutineRecord> {
    if (!this.loaded) await this.load();

    // An unknown trigger or execution would be dropped as a bad record on the next read, so refuse it here.
    if (!isRoutineTrigger(input.trigger)) throw new Error(`RoutinesStore.add: trigger must be 'schedule' or 'shutdown': ${String(input.trigger)}`);
    if (!isRoutineExecution(input.execution)) {
      throw new Error(`RoutinesStore.add: execution must be 'llm-session' or 'notification-only': ${String(input.execution)}`);
    }
    if (input.execution === "template-run") {
      assertHostDecisionProof(proof, { allowTailnet: true });
      if (input.trigger !== "schedule" || !isRoutineScheduleShape(input.schedule) || (!input.schedule.at && input.schedule.repeat?.kind !== "cron") || input.createdBy !== "user"
        || input.prePrompt !== undefined || input.notificationTitle !== undefined || input.notificationBody !== undefined
        || input.scope !== undefined || input.source !== undefined) throw new Error("Invalid template routine");
    }
    const normalizedSchedule = validateRoutineContent("add", input);
    if (input.targetSessionId !== undefined && !canConnect(input.targetSessionId, input.trigger, input.execution)) {
      throw new Error("RoutinesStore.add: targetSessionId must be a valid chat id on a scheduled llm-session item");
    }
    const normalizedProjectRoot = typeof input.projectRoot === "string" ? input.projectRoot.trim() : "";
    if ((!normalizedProjectRoot && input.execution !== "template-run") || normalizedProjectRoot.length > MAX_PROJECT_ROOT_LENGTH) {
      throw new Error(`RoutinesStore.add: projectRoot is required (a non-empty string of at most ${MAX_PROJECT_ROOT_LENGTH} characters)`);
    }
    if (input.changesProjectFiles === true && (!canChangeProjectFiles(input.trigger, input.execution) || !normalizedProjectRoot)) {
      throw new Error("RoutinesStore.add: changesProjectFiles needs a scheduled turn in a project");
    }
    if (!isActor(input.createdBy)) {
      throw new Error("RoutinesStore.add: createdBy is required and must be 'user' or 'agent'");
    }

    // Idempotency identity — validate the optional `source` marker length cap (SOT). Empty/whitespace-only collapses to unset so it never matches a real
    // suggestion marker in hasRoutineBySource.
    let normalizedSource: string | undefined;
    if (input.source !== undefined) {
      if (typeof input.source !== "string" || input.source.length > MAX_ROUTINE_SOURCE_LENGTH) {
        throw new Error(
          `RoutinesStore.add: source must be a string of at most ${MAX_ROUTINE_SOURCE_LENGTH} characters`,
        );
      }
      const trimmedSource = input.source.trim();
      normalizedSource = trimmedSource.length > 0 ? trimmedSource : undefined;
    }
    // Permission policy Layer 4 — `scope` is the canonical shape. When omitted, default to deny-all so new call sites cannot accidentally expose plugins.
    const inputScope = input.scope;
    let normalizedPluginIds: RoutineScope["pluginIds"] =
      inputScope?.pluginIds ?? { mode: "deny-all" };
    let normalizedForcedPluginIds: string[] = [];

    if (inputScope?.pluginIds.mode === "allow") {
      const trimmed = inputScope.pluginIds.ids.map((p) => p.trim()).filter(Boolean);
      if (trimmed.some((p) => !isValidPluginId(p))) {
        throw new Error(
          "RoutinesStore.add: scope.pluginIds.ids entries must be valid plugin ids",
        );
      }
      normalizedPluginIds = { mode: "allow", ids: [...new Set(trimmed)] };
    }
    if (inputScope?.forcedPluginIds) {
      const trimmedForced = inputScope.forcedPluginIds.map((p) => p.trim()).filter(Boolean);
      if (trimmedForced.some((p) => !isValidPluginId(p))) {
        throw new Error(
          "RoutinesStore.add: scope.forcedPluginIds entries must be valid plugin ids",
        );
      }
      normalizedForcedPluginIds = [...new Set(trimmedForced)];
    }
    const normalizedScope: RoutineScope = {
      pluginIds: normalizedPluginIds,
      forcedPluginIds: normalizedForcedPluginIds,
      directories: inputScope?.directories ? [...inputScope.directories] : [],
    };

    const record: RoutineRecord = {
      id: randomUUID(),
      trigger: input.trigger,
      schedule: normalizedSchedule,
      execution: input.execution,
      prePrompt: input.prePrompt,
      ...(ownerTypedPrompt && input.createdBy === "user" && typeof input.prePrompt === "string" ? { skillMemoryOwnerPromptDigest: sha256Hex(input.prePrompt) } : {}),
      ...(input.createdBy === "user" && !input.source && input.prePrompt ? { personPromptDigest: sha256Hex(input.prePrompt) } : {}),
      title: input.title,
      notificationTitle: input.notificationTitle,
      notificationBody: input.notificationBody,
      scope: normalizedScope,
      createdAt: new Date().toISOString(),
      ...(normalizedSource !== undefined ? { source: normalizedSource } : {}),
      ...(normalizedProjectRoot ? { projectRoot: normalizedProjectRoot } : {}),
      createdBy: input.createdBy,
      ...(input.changesProjectFiles === true ? { changesProjectFiles: true as const } : {}),
      ...(input.targetSessionId !== undefined ? { targetSessionId: input.targetSessionId } : {}),
    };

    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      if (record.targetSessionId) this.assertChatLinkable(file, record.targetSessionId);
      const nowMs = Date.now();
      // Only remaining automatic fires count toward the model-loop limit. Edits that add an automatic fire check the same limit.
      if (isLiveLlmRoutine(record, nowMs)) admitLiveLlmRoutine(file.routines, nowMs);
      if (file.routines.length >= MAX_PERSISTED_ROUTINES) {
        throw new Error(
          `RoutinesStore.add: stored routine cap reached (${MAX_PERSISTED_ROUTINES}); remove a stored routine first`,
        );
      }
      file.routines.push(record);
      await this.persist(file);
      return record;
    });
  }

  async dismiss(id: string): Promise<boolean> {
    if (!this.loaded) await this.load();
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const r = file.routines.find((x) => x.id === id);
      if (!r) {
        this.cache = file.routines;
      this.invalidCache = file.invalid;
        return false;
      }
      r.dismissedAt = new Date().toISOString();
      await this.persist(file);
      return true;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.withTemplateSchedule(id, remove => remove());
  }

  private async removeLocked(id: string): Promise<boolean> {
    if (!this.loaded) await this.load();
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const record = file.routines.find(r => r.id === id);
      if (record?.execution === "template-run" && await this.getActiveTemplateAttachment(id)) {
        throw new AttachedTemplateRoutineError();
      }
      const before = file.routines.length + file.invalid.length;
      file.routines = file.routines.filter((r) => r.id !== id);
      file.invalid = file.invalid.filter((held) => held.id !== id);
      const removed = file.routines.length + file.invalid.length !== before;
      await this.persist(file);
      return removed;
    });
  }

  // Permanently remove a deleted workspace root from every persisted routine scope. The whole read/mutate/write transaction shares the store file lock, so
  // a concurrent routine mutation cannot resurrect a stale directory.
  async revokeWorkspaceRoot(
    root: string,
    options?: { preserveRoots?: readonly string[] },
  ): Promise<{
    routinesUpdated: number;
    directoriesRemoved: number;
  }> {
    if (!this.loaded) await this.load();
    const isWindows = process.platform === "win32";
    const posixRetention = isWindows ? undefined : routineScopeRetention(root, options?.preserveRoots);
    if (!isWindows && !posixRetention) return { routinesUpdated: 0, directoriesRemoved: 0 };
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const { routinesUpdated, directoriesRemoved } = withLocalityDecision(() => {
        const retainedOf = posixRetention ?? routineScopeRetention(root, options?.preserveRoots);
        if (!retainedOf) return { routinesUpdated: 0, directoriesRemoved: 0 };
        let routinesUpdated = 0;
        let directoriesRemoved = 0;
        for (const routine of file.routines) {
          if (!routine.scope) continue;
          const retained = retainedOf(routine.scope.directories);
          const removed = routine.scope.directories.length - retained.length;
          if (removed === 0) continue;
          routine.scope.directories = retained;
          routinesUpdated += 1;
          directoriesRemoved += removed;
        }
        return { routinesUpdated, directoriesRemoved };
      });
      if (directoriesRemoved > 0) {
        await this.persist(file);
      }
      this.cache = file.routines;
      this.invalidCache = file.invalid;
      return { routinesUpdated, directoriesRemoved };
    });
  }

  // The removal preview: how many routines `revokeWorkspaceRoot` would narrow now, by the same predicate, writing nothing.
  async countRoutinesScopedToWorkspaceRoot(
    root: string,
    options?: { preserveRoots?: readonly string[] },
  ): Promise<number> {
    if (!this.loaded) await this.load();
    const isWindows = process.platform === "win32";
    const posixRetention = isWindows ? undefined : routineScopeRetention(root, options?.preserveRoots);
    if (!isWindows && !posixRetention) return 0;
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      return withLocalityDecision(() => {
        const retainedOf = posixRetention ?? routineScopeRetention(root, options?.preserveRoots);
        if (!retainedOf) return 0;
        return file.routines.filter((routine) =>
          routine.scope ? retainedOf(routine.scope.directories).length !== routine.scope.directories.length : false,
        ).length;
      });
    });
  }

  // Patch a subset of mutable fields on a routine record. Only the fields present in `patch` are written; undefined values are ignored. Returns the
  // updated record, or null if not found.
  async update(
    id: string,
    patch: Partial<Pick<RoutineRecord, "lastFiredMinuteUTC" | "lastFiredAt" | "lastRoutineSessionId" | "dismissedAt">>,
  ): Promise<RoutineRecord | null> {
    if (!this.loaded) await this.load();
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const r = file.routines.find((x) => x.id === id);
      if (!r) {
        this.cache = file.routines;
      this.invalidCache = file.invalid;
        return null;
      }
      if (patch.lastFiredMinuteUTC !== undefined) r.lastFiredMinuteUTC = patch.lastFiredMinuteUTC;
      if (patch.lastFiredAt !== undefined) r.lastFiredAt = patch.lastFiredAt;
      if (patch.lastRoutineSessionId !== undefined) r.lastRoutineSessionId = patch.lastRoutineSessionId;
      if (patch.dismissedAt !== undefined) r.dismissedAt = patch.dismissedAt;
      await this.persist(file);
      return r;
    });
  }

  // The user saw the result of the fire at `firedAt`. Only the current fire can be acknowledged: an acknowledgement for an older fire
  // would mark a newer result or failure seen that the user never saw, so it changes nothing.
  async acknowledgeResult(id: string, firedAt: string): Promise<RoutineRecord | null> {
    return this.mutate(id, (r) => {
      if (r.lastFiredAt !== firedAt) return false;
      r.lastResultAcknowledgedAt = firedAt;
      if (r.lastFailure && r.lastFailure.firedAt === firedAt && !r.lastFailure.acknowledgedAt) {
        r.lastFailure.acknowledgedAt = new Date().toISOString();
      }
      return true;
    });
  }

  // The user acknowledged the failure of the fire at `failureFiredAt` from 확인 필요. Only that failure is cleared: when a newer fire has
  // failed (or a success cleared it) since the user saw the card, the acknowledgement is stale and changes nothing.
  async acknowledgeFailure(id: string, failureFiredAt: string): Promise<"acknowledged" | "stale" | "not-found"> {
    let stale = false;
    const updated = await this.mutate(id, (r) => {
      if (r.lastFailure?.firedAt !== failureFiredAt) {
        stale = true;
        return false;
      }
      delete r.lastFailure;
      return true;
    });
    if (!updated) return "not-found";
    return stale ? "stale" : "acknowledged";
  }

  /** Notification delivery retains its existing outcome behavior: timing never creates or clears attention state. */
  async recordNotificationRunMetrics(id: string, firedAt: string, metrics: RoutineRunMetrics): Promise<RoutineRecord | null> {
    const run: RoutineRun = { routineId: id, firedAt, status: "done", metrics, owningChatId: null };
    if (!isValidStoredRun(run, id)) throw new Error("Invalid routine run metrics");
    return this.mutate(id, (record) => {
      if (record.execution !== "notification-only") throw new Error("Expected a notification routine");
      appendRoutineRun(record, run);
      return true;
    });
  }

  // Keep metrics by fire even when runs overlap. Only the current fire may change the item's attention state.
  // Success clears the failure. A failed one-shot that consumed its slot is restored for review without scheduling another fire.
  // Shutdown routines stay dismissed so they cannot run again at every quit.
  async recordRunOutcome(id: string, firedAt: string, outcome: RoutineRunOutcome, metrics?: RoutineRunMetrics, sessionId?: string, owningChatId: string | null = null, chatTitle?: string): Promise<RoutineRecord | null> {
    const run = routineRunFromOutcome(id, firedAt, outcome, metrics, sessionId, owningChatId);
    return this.mutate(id, (routine) => applyRunOutcome(routine, run, outcome), { delivery: chatTitle === undefined ? undefined : { run, title: chatTitle } });
  }

  async recordTemplateScheduleOutcome(id: string, firedAt: string, outcome: ScheduledRunOutcome): Promise<RoutineRecord | null> {
    if (!Number.isFinite(Date.parse(firedAt))) throw new Error("Invalid template schedule fire time");
    return this.mutate(id, (r) => {
      if (r.execution !== "template-run") throw new Error("Expected a template routine");
      const previous = r.scheduleBreaker;
      if (r.pausedAt || (previous && firedAt < previous.firedAt)) return false;
      // A manual retry can complete the latest firing after its initial bad outcome was persisted.
      if (previous?.firedAt === firedAt && (outcome !== "completed" || previous.consecutiveBad === 0)) return false;
      const next = nextScheduleState({ consecutiveBad: previous?.consecutiveBad ?? 0 }, outcome);
      r.scheduleBreaker = { consecutiveBad: next.consecutiveBad, firedAt };
      if (next.consecutiveBad === SCHEDULE_BREAKER_THRESHOLD) pauseRoutine(r, "schedule-breaker");
      return true;
    }, { skipDismissed: true });
  }

  // The fire at `firedAt` did not run because its connected chat was busy. A one-shot stays listed as skipped instead of done; it is not
  // fired again by itself. A later fire is left as it is; null when the item is gone.
  async markChatBusy(id: string, firedAt: string, owningChatId: string | null, chatTitle?: string): Promise<RoutineRecord | null> {
    const run: RoutineRun = { routineId: id, firedAt, status: "skipped", reason: { code: "chat-busy" }, owningChatId, ...(owningChatId ? { sessionId: owningChatId } : {}) };
    return this.mutate(id, (r) => {
      appendRoutineRun(r, run);
      if (r.lastFiredAt !== firedAt) return true;
      if (r.targetSessionId) delete r.pendingChatId;
      r.lastSkippedReason = "chat-busy";
      if (isOneShot(r) && r.dismissedAt === r.lastFiredAt) delete r.dismissedAt;
      return true;
    }, { delivery: chatTitle === undefined ? undefined : { run, title: chatTitle } });
  }

  // A user edit from the schedule panel, validated exactly as add validates. Null for an unknown or dismissed item.
  async edit(
    id: string,
    patch: RoutineEditPatch,
    proof?: HostDecisionProof,
    ownerTypedPrompt?: true,
    by: RoutineActor = "user",
  ): Promise<RoutineRecord | null> {
    return this.mutate(id, (r, file) => {
      if (r.dismissedAt) return false;
      const nowMs = Date.now();
      if ((patch as { execution?: unknown }).execution === "template-run" || r.execution === "template-run") {
        assertHostDecisionProof(proof);
        if (Object.keys(patch).some(key => key !== "title" && key !== "schedule")) throw new WorkflowTemplateError("invalid-input");
      }
      if (patch.schedule !== undefined && r.trigger !== "schedule") {
        throw new Error("RoutinesStore.edit: a shutdown item has no schedule");
      }
      const next: StoredRoutine = {
        ...r,
        schedule: r.schedule && { ...r.schedule },
        ...(patch.prePrompt !== undefined ? { prePrompt: patch.prePrompt } : {}),
        ...(patch.notificationTitle !== undefined ? { notificationTitle: patch.notificationTitle } : {}),
        ...(patch.notificationBody !== undefined ? { notificationBody: patch.notificationBody } : {}),
      };
      const schedule = validateRoutineContent("edit", { ...next, schedule: patch.schedule ?? next.schedule });
      if (typeof patch.targetSessionId === "string" && !canConnect(patch.targetSessionId, next.trigger, next.execution)) {
        throw new Error("RoutinesStore.edit: targetSessionId must be a valid chat id on a scheduled llm-session item");
      }
      if (typeof patch.targetSessionId === "string") this.assertChatLinkable(file, patch.targetSessionId);
      if (patch.title === null) delete next.title;
      else if (patch.title !== undefined) next.title = patch.title;
      if (patch.prePrompt !== undefined) {
        if (ownerTypedPrompt && r.createdBy === "user") next.skillMemoryOwnerPromptDigest = sha256Hex(patch.prePrompt);
        else if (r.prePrompt !== patch.prePrompt) delete next.skillMemoryOwnerPromptDigest;
        if (by === "user") next.personPromptDigest = sha256Hex(patch.prePrompt);
        else if (r.prePrompt !== patch.prePrompt) delete next.personPromptDigest;
        // The person allowed the files for the task they saw.
        if (by === "agent" && r.prePrompt !== patch.prePrompt) delete next.changesProjectFiles;
      }
      if (patch.changesProjectFiles !== undefined) {
        if (by !== "user" || !canChangeProjectFiles(next.trigger, next.execution) || !next.projectRoot) {
          throw new Error("RoutinesStore.edit: only the person sets changesProjectFiles, on a scheduled turn in a project");
        }
        if (patch.changesProjectFiles) next.changesProjectFiles = true;
        else delete next.changesProjectFiles;
      }
      // A new schedule is a new series: the previous cron minute keys and skip markers belong to the old one, and a one-shot given
      // a new time is due again and no longer missed. A re-save that fires at the same times (key order, `{at}` vs a "none" repeat,
      // an offset spelling of the same instant, a padded cron) is not new, so a fired one-shot or a cron minute cannot fire twice.
      if (patch.schedule !== undefined && scheduleIdentity(schedule) !== scheduleIdentity(r.schedule)) {
        next.schedule = schedule;
        delete next.oneShotSlotConsumed;
        delete next.missedAt;
        delete next.lastFiredMinuteUTC;
        delete next.lastSkippedMinuteUTC;
        delete next.lastSkippedReason;
        if (isOneShot(next)) {
          delete next.lastFiredAt;
          delete next.resumedAt;
        }
      }
      if (patch.targetSessionId !== undefined) {
        const disconnected = r.orphanedAt || this.getDeletionDisplay(r);
        delete next.pendingChatId;
        if (patch.targetSessionId === null) delete next.targetSessionId;
        else next.targetSessionId = patch.targetSessionId;
        // Relinking or unlinking a 대화 없음 item works like resume: what it missed is not replayed.
        if (disconnected) {
          const now = new Date(nowMs).toISOString();
          delete next.orphanedAt;
          recordScheduleResume(next, now);
          advanceRepeatingSchedule(next, now);
        }
      }
      if (isLiveLlmRoutine(next, nowMs) && !isLiveLlmRoutine(r, nowMs)) {
        admitLiveLlmRoutine(file.routines, nowMs, id);
      }
      return next;
    }, { skipDismissed: true });
  }

  /** Provision the first chat against the current schedule record, excluding concurrent edits and deletion. */
  async createScheduleChat(id: string, provision: (chatId: string) => Promise<void>): Promise<string> {
    if (!this.loaded) await this.load();
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const routine = file.routines.find((record) => record.id === id);
      if (routine?.trigger !== "schedule" || routine.execution !== "llm-session" || routine.targetSessionId !== undefined || !routine.pendingChatId
        || isAttachedToDeletingChat(file, routine)) {
        throw new Error("Schedule no longer needs a conversation");
      }
      const chatId = routine.pendingChatId;
      await provision(chatId);
      routine.targetSessionId = chatId;
      await this.persist(file);
      return chatId;
    });
  }

  /** Record interrupted first fires before the scheduler starts admitting new ones. */
  async recoverScheduleChatProvisioning(): Promise<void> {
    try {
      if (!this.loaded) await this.load();
      for (const routine of this.cache) {
        const firedAt = interruptedScheduleChatFire(routine);
        if (firedAt && !this.pendingChatDeletions.some(({ chatId }) => isAttachedToChat(routine, chatId))) await this.recordRunOutcome(routine.id, firedAt, INTERRUPTED_SCHEDULE_CHAT);
      }
    } catch (error) {
      if (this.loaded) throw error;
      log.warn("Routine recovery paused. Verify or restore routines.json before retrying.");
    }
  }

  listChatScheduleIds(chatId: string): string[] {
    return this.cache.filter((routine) => isAttachedToChat(routine, chatId)).map(({ id }) => id);
  }

  /** Reserve deletion against first-chat provisioning before releasing the schedule queue for artifact I/O. */
  async deleteChat(
    chatId: string,
    removeArtifacts: () => Promise<void>,
    hasTranscript: () => boolean,
    confirmedIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (!this.loaded) await this.load();
    await this.withChatDeletion(chatId, async () => {
      const resuming = await withInProcessFileQueue(this.filePath, async () => {
        const file = await this.read();
        const pending = file.pendingChatDeletions.find((entry) => entry.chatId === chatId);
        // Explicit retries preserve the recorded choice once the transcript is gone.
        if (pending && !hasTranscript()) return true;
        const scheduleIds = file.routines.filter((routine) => isAttachedToChat(routine, chatId)).map(({ id }) => id);
        const deletion: ChatDeletion = {
          chatId, scheduleIds,
          ...(confirmedIds === undefined
            ? { choice: "keep" }
            : { choice: "delete", deleteScheduleIds: scheduleIds.filter((id) => confirmedIds.has(id)) }),
        };
        file.pendingChatDeletions = file.pendingChatDeletions.filter((entry) => entry.chatId !== chatId);
        file.pendingChatDeletions.push(deletion);
        await this.persist(file, false);
        return false;
      });
      const hadTranscript = hasTranscript();
      try {
        await removeArtifacts();
      } catch (error) {
        // A missing transcript on entry can be a reserved first fire.
        const disconnected = !hasTranscript() && (hadTranscript || resuming || this.isChatDeleted?.(chatId) === true);
        if (disconnected) this.showChatDeletion(chatId, true, "finalizing");
        else await this.finalizeChatDeletionWithRetry(chatId, false);
        throw error;
      }
      await this.finalizeChatDeletionWithRetry(chatId, true);
    });
  }

  private withChatDeletion<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    return withInProcessFileQueue(join(`${this.filePath}.chats`, chatId), work);
  }

  private showChatDeletion(chatId: string, disconnected: boolean, status: NonNullable<RoutineRecord["chatDeletionStatus"]>): void {
    this.deletionDisplay.set(chatId, { disconnected, status });
    this.changed.emit();
  }

  private async settleChatDeletion(chatId: string, deleted: boolean): Promise<void> {
    await withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const deletion = file.pendingChatDeletions.find((entry) => entry.chatId === chatId);
      if (deletion) {
        if (deleted) finishChatDeletion(file, deletion);
        file.pendingChatDeletions = file.pendingChatDeletions.filter((entry) => entry !== deletion);
      }
      // A prior rename can have landed even though its directory sync failed. Retry the durable write.
      await this.persist(file, false);
      this.deletionDisplay.delete(chatId);
      this.changed.emit();
    });
  }

  private async finalizeChatDeletionWithRetry(chatId: string, deleted: boolean): Promise<void> {
    if (deleted) this.showChatDeletion(chatId, true, "finalizing");
    for (let attempt = 1; ; attempt++) {
      try {
        await this.settleChatDeletion(chatId, deleted);
        return;
      } catch (error) {
        log.warn("Conversation deletion settlement failed for %s (attempt %d): %s", chatId, attempt, errorMessage(error));
        if (attempt >= MAX_CHAT_DELETION_ATTEMPTS) {
          this.showChatDeletion(chatId, deleted, "failed");
          throw error;
        }
        await sleep(CHAT_DELETION_RETRY_DELAY_MS * attempt);
      }
    }
  }

  /** Reserve each recovery attempt durably before touching session artifacts. A failed record cannot block the others. */
  async recoverChatDeletions(
    recover: (chatId: string, reserve: () => Promise<boolean>) => Promise<boolean | undefined>,
    hasTranscript: (chatId: string) => boolean,
  ): Promise<number> {
    if (!this.loaded) await this.load();
    let failed = 0;
    for (const { chatId } of this.pendingChatDeletions) {
      await this.withChatDeletion(chatId, async () => {
        // A direct retry can settle this record while an earlier chat waits.
        const pending = this.pendingChatDeletions.find((entry) => entry.chatId === chatId);
        if (!pending) return;
        let attempts = pending.recoveryAttempts ?? 0;
        let reserved = false;
        try {
          const reserve = () => withInProcessFileQueue(this.filePath, async () => {
            const file = await this.read();
            const deletion = file.pendingChatDeletions.find((entry) => entry.chatId === chatId);
            if (!deletion) return false;
            attempts = deletion.recoveryAttempts ?? 0;
            if (attempts >= MAX_CHAT_DELETION_ATTEMPTS) return false;
            deletion.recoveryAttempts = attempts + 1;
            await this.persist(file, false);
            attempts += 1;
            reserved = true;
            return true;
          });
          const deleted = attempts < MAX_CHAT_DELETION_ATTEMPTS ? await recover(chatId, reserve) : undefined;
          if (deleted !== undefined) {
            await this.settleChatDeletion(chatId, deleted);
            return;
          }
          if (attempts < MAX_CHAT_DELETION_ATTEMPTS) return;
        } catch (error) {
          log.warn("Conversation deletion recovery failed for %s (attempt %d): %s", chatId, attempts, errorMessage(error));
        }
        // A lease that could not be acquired has no attempt to count, but
        // the user still needs to know the attached schedules are on hold.
        const report = !reserved || attempts >= MAX_CHAT_DELETION_ATTEMPTS;
        if (report) failed += 1;
        try {
          const disconnected = !hasTranscript(chatId);
          if (report || disconnected) this.showChatDeletion(chatId, disconnected, report ? "failed" : "finalizing");
        } catch (error) {
          log.warn("Conversation transcript could not be checked for %s: %s", chatId, errorMessage(error));
          this.showChatDeletion(chatId, false, "failed");
          if (!report) failed += 1;
        }
      });
    }
    return failed;
  }

  async pause(id: string, by: RoutineActor): Promise<RoutineRecord | null> {
    return this.mutate(id, r => pauseRoutine(r, by), { skipDismissed: true });
  }

  async recordPausedOneShotMisses(observedAt: Date, onStart: () => void): Promise<void> {
    await withInProcessFileQueue(this.filePath, async () => {
      onStart();
      const nowMs = observedAt.getTime();
      const now = observedAt.toISOString();
      const file = await this.read();
      let changed = false;
      for (const routine of file.routines) {
        if (routine.dismissedAt || !hasUnrecordedPausedOneShotMiss(routine, nowMs)) continue;
        if (recordScheduleMiss(routine, now)) changed = true;
      }
      if (changed) await this.persist(file);
      else this.accept(file);
    });
  }

  // Resuming does not replay what was paused: a repeating item's next fire moves past now, and a one-shot whose time passed is
  // missed until the user runs it now or gives it a new time.
  async resume(id: string): Promise<RoutineRecord | null> {
    return this.mutate(id, (r) => {
      if (!r.pausedAt) return false;
      const now = new Date().toISOString();
      recordScheduleResume(r, now);
      delete r.pausedAt;
      delete r.pausedBy;
      if (r.execution === "template-run" && r.lastFiredAt) r.scheduleBreaker = { consecutiveBad: 0, firedAt: r.lastFiredAt };
      advanceRepeatingSchedule(r, now);
      return true;
    }, { skipDismissed: true });
  }

  // `apply` can mutate the record and report whether it changed, or return a replacement record.
  private async mutate(
    id: string,
    apply: (record: StoredRoutine, file: RoutinesFile) => boolean | StoredRoutine,
    options?: { skipDismissed?: boolean; delivery?: { run: RoutineRun; title: string } },
  ): Promise<RoutineRecord | null> {
    if (!this.loaded) await this.load();
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const index = file.routines.findIndex((x) => x.id === id);
      const r = file.routines[index];
      this.cache = file.routines;
      this.invalidCache = file.invalid;
      const target = options?.delivery?.run.owningChatId;
      const delivery = target && (this.isChatDeleted?.(target) || this.hasChatTranscript?.(target) === false) ? undefined : options?.delivery;
      if (delivery) queueChatDelivery(file, delivery.run, delivery.title);
      const active = r && !(options?.skipDismissed && r.dismissedAt) ? r : undefined;
      const changed = active && apply(active, file);
      if (typeof changed === "object") file.routines[index] = changed;
      if (changed || delivery) await this.persist(file);
      return active ? cloneRecord(file.routines[index]) : null;
    });
  }

  /** A fire and its attachment are registered together against reattach and detach. */
  registerTemplateFire(id: string, options?: RoutineFireOptions): Promise<TemplateRoutineFire | null> {
    return this.withTemplateSchedule(id, async () => {
      const routine = await this.markFired(id, [], options);
      if (!routine) return null;
      const attachments = this.requireTemplateAttachments();
      let active: ScheduleAttachment | undefined;
      try {
        active = (await attachments.listByRoutine(id)).find(attachment => attachment.detachedAt === undefined);
      } catch (error) {
        log.warn("template attachment could not be read for fire (id=%s): %s", id, errorMessage(error));
        return { routine, attachment: { reason: "attachment-unavailable" } };
      }
      return { routine, attachment: active ? { id: active.id } : { reason: "attachment-missing" } };
    });
  }

  // Mark a routine as fired. Completed one-shots without attention are dismissed. For repeating routines, advances the next-fire time using the cron
  // evaluator. Returns the updated record.
  // `scheduled` marks a scheduler pass: the scan decided due-ness from a snapshot taken before an await, so the item is re-checked
  // here inside the file queue. A paused item never fires, on either path.
  async markFired(id: string, missingPluginIds: string[] = [], options?: RoutineFireOptions): Promise<RoutineRecord | null> {
    if (!this.loaded) await this.load();
    return withInProcessFileQueue(this.filePath, async () => {
      const file = await this.read();
      const r = file.routines.find((x) => x.id === id);
      const nowMs = Date.now();
      // Dismissed applies to every path: run-now and quit read their item before an await, too.
      const stale = r !== undefined && ((Boolean(r.dismissedAt) && !(r.targetSessionId && !options?.scheduled)) || (options?.scheduled === true && (
        isOneShotSpent(r, nowMs)
        || (r.schedule?.repeat?.kind !== "cron" && r.schedule?.at !== undefined && Date.parse(r.schedule.at) > nowMs)
      )));
      if (!r || r.pausedAt || r.orphanedAt || stale || isAttachedToDeletingChat(file, r)
        || (options?.expectedChatId !== undefined && r.targetSessionId !== options.expectedChatId)
        || (options?.manualMinuteUTC !== undefined && r.lastFiredMinuteUTC === options.manualMinuteUTC)) {
        this.cache = file.routines;
        this.invalidCache = file.invalid;
        return null;
      }
      const firedAt = nextRoutineFireTime(r, nowMs);
      if (r.schedule?.at !== undefined && isOneShot(r)) {
        r.oneShotSlotConsumed = isOneShotSpent(r, nowMs) || nowMs >= Date.parse(r.schedule.at);
      }
      r.lastFiredAt = firedAt;
      if (r.trigger === "schedule" && r.execution === "llm-session" && !r.targetSessionId) {
        r.pendingChatId ??= createDlpSafeUuid();
      }
      if (options?.manualMinuteUTC !== undefined && r.schedule?.repeat?.kind === "cron") r.lastFiredMinuteUTC = options.manualMinuteUTC;
      delete r.lastSkippedReason;
      delete r.lastTemplateSkip;
      delete r.lastSkippedMinuteUTC;
      if (missingPluginIds.length > 0) r.needsAttention = { missingPluginIds: [...missingPluginIds] };
      else delete r.needsAttention;
      delete r.lastRoutineSessionId;
      const repeat = r.schedule?.repeat;
      if (!repeat || repeat.kind === "none") {
        // A partial run stays visible even if it consumed the slot.
        if (isOneShotSlotConsumed(r) && missingPluginIds.length === 0 && r.execution !== "template-run") r.dismissedAt = firedAt;
      } else advanceRepeatingSchedule(r, firedAt);
      // cron routines: next-fire is re-computed by the scheduler each tick — no need to advance `at` here.
      await this.persist(file);
      return cloneRecord(r);
    });
  }

  // Keep a skipped routine visible without creating a result or consuming a one-shot.
  async markPluginsMissing(id: string, missingPluginIds: string[], now: string, minuteUTC?: string, scheduled = false, expectedChatId?: string): Promise<{ routine: RoutineRecord; firedAt: string } | null> {
    let firedAt: string | undefined;
    const routine = await this.mutate(id, (r, file) => {
      if (r.pausedAt || r.orphanedAt || isAttachedToDeletingChat(file, r) || (r.dismissedAt && (scheduled || !r.targetSessionId))) return false;
      if (expectedChatId !== undefined && r.targetSessionId !== expectedChatId) return false;
      if (minuteUTC !== undefined && r.lastSkippedMinuteUTC === minuteUTC) return false;
      if (scheduled && (isOneShotSpent(r, Date.now()) || (isOneShot(r) && r.lastSkippedReason === "plugins-missing"))) return false;
      firedAt = nextRoutineFireTime(r, Date.parse(now));
      r.lastSkippedReason = "plugins-missing";
      r.needsAttention = { missingPluginIds: [...missingPluginIds] };
      if (minuteUTC !== undefined) r.lastSkippedMinuteUTC = minuteUTC;
      const run: RoutineRun = { routineId: id, firedAt, status: "skipped", reason: { code: "plugins-missing" }, owningChatId: r.targetSessionId ?? null, ...(r.targetSessionId ? { sessionId: r.targetSessionId } : {}) };
      appendRoutineRun(r, run);
      if (r.targetSessionId) queueChatDelivery(file, run, r.title ?? r.notificationTitle ?? id.slice(0, 8));
      advanceRepeatingSchedule(r, firedAt);
      return true;
    });
    return routine && firedAt ? { routine, firedAt } : null;
  }
}

function nextRoutineFireTime(routine: RoutineRecord, now: number): string {
  const previousFire = Date.parse(routine.lastFiredAt ?? "") || 0;
  const previousRun = Date.parse(routine.runs?.at(-1)?.firedAt ?? "") || 0;
  return new Date(Math.max(now, previousFire + 1, previousRun + 1)).toISOString();
}

function inProject(
record: Pick<RoutineRecord, "projectRoot">, projectRoot: string | undefined): boolean {
  return projectRoot === undefined || record.projectRoot === undefined || projectRootEquals(record.projectRoot, projectRoot);
}

function pauseRoutine(routine: RoutineRecord, by: NonNullable<RoutineRecord["pausedBy"]>): boolean {
  if (routine.pausedAt) return false;
  routine.pausedAt = new Date().toISOString();
  routine.pausedBy = by;
  return true;
}

function advanceRepeatingSchedule(routine: RoutineRecord, now: string): void {
  const schedule = routine.schedule;
  if (!schedule) return;
  const next = advanceRepeatAt(schedule.at ?? now, schedule.repeat, Date.parse(now));
  // cron routines: next-fire is re-computed by the scheduler each tick — no `at` to advance.
  if (next !== null) schedule.at = next;
}

// Shared by add and edit so the two cannot disagree about a limit. Returns the schedule with `at` normalized to UTC ISO.
function validateRoutineContent(
  op: "add" | "edit",
  input: Pick<AddRoutineInput, "schedule" | "execution" | "prePrompt" | "notificationTitle">,
): RoutineSchedule | undefined {
  const label = `RoutinesStore.${op}`;
  let normalizedAt: string | undefined;
  if (input.schedule?.at !== undefined) {
    const validation = validateScheduleAt(input.schedule.at);
    if (!validation.ok) {
      throw new Error(`${label}: invalid schedule.at (${validation.error}): ${input.schedule.at}`);
    }
    normalizedAt = new Date(input.schedule.at).toISOString();
  }
  // Non-cron repeats require schedule.at or the scheduler can never fire them.
  if (input.schedule?.repeat) {
    const kind = input.schedule.repeat.kind;
    if (kind !== "cron" && !input.schedule.at) {
      throw new Error(
        `${label}: schedule.at is required for repeat.kind="${kind}" (non-cron repeats fire on a fixed instant)`,
      );
    }
  }
  if (input.schedule?.repeat?.kind === "cron") {
    const expr = (input.schedule.repeat as { kind: "cron"; expression: string }).expression;
    if (typeof expr !== "string" || expr.length > MAX_CRON_EXPR_LENGTH) {
      throw new Error(`${label}: cron expression too long or invalid type (max ${MAX_CRON_EXPR_LENGTH} chars)`);
    }
    if (!expr.trim() || !isValidCronExpression(expr)) {
      throw new Error(`${label}: invalid cron expression: ${String(expr)}`);
    }
  }
  if (input.schedule?.repeat?.kind === "interval") {
    const intervalMs = (input.schedule.repeat as { kind: "interval"; intervalMs: number }).intervalMs;
    if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_FUTURE_OFFSET_MS) {
      throw new Error(
        `${label}: intervalMs out of range (min ${MIN_INTERVAL_MS}ms, max ${MAX_FUTURE_OFFSET_MS}ms): ${String(intervalMs)}`,
      );
    }
  }
  if (input.execution === "llm-session" && (!input.prePrompt || input.prePrompt.trim().length === 0)) {
    throw new Error(`${label}: prePrompt is required and must be non-empty for execution='llm-session'`);
  }
  if (input.execution === "notification-only" && (!input.notificationTitle || input.notificationTitle.trim().length === 0)) {
    throw new Error(`${label}: notificationTitle is required and must be non-empty for execution='notification-only'`);
  }
  return input.schedule
    ? { ...input.schedule, ...(normalizedAt !== undefined ? { at: normalizedAt } : {}) }
    : undefined;
}

interface RemoveRoutineDeps {
  routinesStore: Pick<RoutinesStore, "remove">;
  memoryManager: { sessions: Pick<MemoryManager["sessions"], "listSessionsByRoutine" | "deleteSession"> };
  /** Ends a deleted run session's session-scoped permissions. Injected: the plugin child bundles this module, and the
   * permissions code must stay out of its module graph. */
  endSessionScope: (sessionId: string) => void | Promise<void>;
}

/** Delete a schedule item and its own runs' sessions. A connected chat is never one of them: its runs carry no routine id. The
 * panel's delete and the agent's routine_schedule remove share this. With the chat handlers running, the runs go through the
 * conversation delete core, so a run conversation a turn holds stays. */
export async function removeRoutineWithRuns(deps: RemoveRoutineDeps, id: string): Promise<boolean> {
  const ok = await deps.routinesStore.remove(id);
  if (!ok) return ok;
  const runs = deps.memoryManager.sessions.listSessionsByRoutine(id).map((session) => session.id);
  const core = conversationDeleteCore();
  if (core) {
    if (runs.length > 0) await core(runs);
    return ok;
  }
  for (const sessionId of runs) {
    await deps.memoryManager.sessions.deleteSession(sessionId);
    await deps.endSessionScope(sessionId);
  }
  return ok;
}
