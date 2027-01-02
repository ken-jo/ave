import { isAttendedSkillMemoryOwner } from "./skill-memory.js";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { type SecuritySettingsDecision, securitySettingsGestures } from "../security-settings-gesture.js";
import { InputAttestationError } from "../../shared/chat-origin.js";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { IpcDeps } from "../types.js";
import type {
  AddRoutineInput,
  RoutineEditPatch,
  RoutineFiredPayload,
  RoutineListResult,
  RoutineOccurrencesResult,
  RoutineRun,
  ScheduleChatRecordsResult,
} from "../../shared/routines-types.js";
import { listRoutineOccurrences } from "../../routines/occurrences.js";
import { isRoutineScheduleShape } from "../../routines/schedule-advance.js";
import { ROUTINES } from "../../shared/ipc-channels.js";
import { ensureSuggestionsSession } from "../../main/suggestions-session.js";
import { AttachedTemplateRoutineError, isRoutineExecution, isRoutineTrigger, isValidRoutineScope, removeRoutineWithRuns } from "../../main/routines-store.js";
import { MAX_ROUTINE_SOURCE_LENGTH } from "../../shared/routines-types.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { projectRootEquals } from "../../shared/project-identity.js";
import { defaultWorkspaceProject, resolveAuthorizedWorkspaceProject } from "../../main/project-root-authorization.js";
import { cannotBeRead, knownMetadata } from "../../memory/session-metadata-read.js";
import { SESSION_UNREADABLE } from "../../shared/session-unreadable.js";

// The month grid spans at most six weeks; a little slack keeps a range that starts mid-day valid.
const MAX_OCCURRENCE_RANGE_MS = 43 * 24 * 60 * 60 * 1000;

const OPTIONAL_TEXT_FIELDS = ["title", "prePrompt", "notificationTitle", "notificationBody"] as const;

// Renderer input crosses a trust boundary: wrong types are refused here, before the store's value validation.
function hasValidFieldTypes(input: Record<string, unknown>, allowNullTitle: boolean): boolean {
  for (const field of OPTIONAL_TEXT_FIELDS) {
    const value = input[field];
    if (value === undefined || typeof value === "string") continue;
    if (field === "title" && allowNullTitle && value === null) continue;
    return false;
  }
  return input.schedule === undefined || isRoutineScheduleShape(input.schedule);
}

// The panel only records which installed template an item came from; other sources (plugin suggestions) are host-only.
const RENDERER_ROUTINE_SOURCE = /^(?:agent-plugin|extension):[^:\s]+:[^:\s]+$/;

function hasValidAddFields(input: Record<string, unknown>): boolean {
  if (!isRoutineTrigger(input.trigger) || !isRoutineExecution(input.execution) || input.execution === "template-run") return false;
  if (input.scope !== undefined && !isValidRoutineScope(input.scope)) return false;
  if (input.changesProjectFiles !== undefined && typeof input.changesProjectFiles !== "boolean") return false;
  if (input.source === undefined) return true;
  return typeof input.source === "string" && input.source.length <= MAX_ROUTINE_SOURCE_LENGTH && RENDERER_ROUTINE_SOURCE.test(input.source);
}

function projectRootFilter(filter: unknown): string | undefined {
  if (!filter || typeof filter !== "object") return undefined;
  const projectRoot = (filter as Record<string, unknown>).projectRoot;
  return typeof projectRoot === "string" && projectRoot.trim() ? projectRoot : undefined;
}

/** Main's half of "the owner typed this prompt": the focused window's own fresh input on exactly this text, or nothing. */
function ownerTypedRecord(event: IpcMainInvokeEvent, ownerTyped: unknown, operation: { channel: string; payload: unknown }): SecuritySettingsDecision | undefined {
  if (ownerTyped !== true || !isAttendedSkillMemoryOwner(event)) return undefined;
  const proof = securitySettingsGestures.consume(event.sender, operation);
  return proof ? securitySettingsGestures.attest({ surface: event.sender, proof }, operation) : undefined;
}

/** The core spends the record. An item whose record does not stand is saved without the mark. */
const ownerTypedPrompt = (record: SecuritySettingsDecision | undefined, operation: { channel: string; payload: unknown }): boolean =>
  record !== undefined && !(securitySettingsGestures.redeemSurface(record, operation) instanceof InputAttestationError);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function registerRoutineHandlers(deps: IpcDeps): void {
  const commands = createCoreCommands();
  const { handleCall } = createCoreChannels(commands);
  const { routinesStore, routinesScheduler, memoryManager } = deps;

  // 대화에 연결: the chat must exist and belong to the item's project. A chat outside any named project belongs to the default
  // workspace, like everywhere else. Null when the chat may be connected, else the error code.
  const chatLinkError = (targetSessionId: string, projectRoot: string | undefined): string | null => {
    if (!memoryManager.sessions.hasSessionTranscript(targetSessionId)) return "chat-not-found";
    const read = memoryManager.sessions.readSessionMetadataStrict(targetSessionId);
    if (cannotBeRead(read)) return SESSION_UNREADABLE;
    const metadata = knownMetadata(read);
    const defaultRoot = () => defaultWorkspaceProject().projectRoot;
    return projectRootEquals(metadata?.projectRoot ?? defaultRoot(), projectRoot ?? defaultRoot()) ? null : "chat-other-project";
  };

  handleCall(ROUTINES.list, ["filter"], ({ filter }: { filter?: unknown }) => {
    if (!routinesStore) return { routines: [], invalid: [] } satisfies RoutineListResult;
    const projectRoot = projectRootFilter(filter);
    const query = filter as { targetSessionId?: unknown; includeCompletedConnected?: unknown } | undefined;
    if (query?.targetSessionId !== undefined) {
      const { targetSessionId } = query;
      if (!isValidSessionId(targetSessionId)) return { routines: [], invalid: [] } satisfies RoutineListResult;
      const routines = routinesStore.list().filter((routine) => routine.targetSessionId === targetSessionId).map((routine) => {
        // Pre-upgrade connected runs recorded the chat in sessionId. An explicit null means unowned.
        const runs = (routine.runs ?? []).filter(({ owningChatId, sessionId }) =>
          (owningChatId === undefined ? sessionId : owningChatId) === targetSessionId);
        const ownsLatestFire = runs.some(({ firedAt }) => firedAt === routine.lastFiredAt);
        const ownsFailure = runs.some(({ firedAt }) => firedAt === routine.lastFailure?.firedAt);
        const { lastFiredAt, oneShotSlotConsumed, lastSkippedReason, lastRoutineSessionId, lastFailure, ...details } = routine;
        return {
          ...details, runs,
          ...(ownsLatestFire ? { lastFiredAt, ...(oneShotSlotConsumed === undefined ? {} : { oneShotSlotConsumed }), lastSkippedReason, lastRoutineSessionId } : {}),
          ...(ownsFailure ? { lastFailure } : {}),
        };
      });
      const ids = new Set(routines.map(({ id }) => id));
      return { routines, invalid: [], running: routinesScheduler?.runningNow().filter(({ routineId }) => ids.has(routineId)) };
    }
    const project = projectRoot === undefined ? undefined : { projectRoot };
    return query?.includeCompletedConnected === true
      ? routinesStore.listScheduleDisplay(project, { includeCompletedConnected: true })
      : routinesStore.listScheduleDisplay(project);
  });

  handleCall(ROUTINES.listChatRecords, ["sessionId"], async ({ sessionId }: { sessionId?: unknown }): Promise<ScheduleChatRecordsResult> => {
    if (!isValidSessionId(sessionId)) return { ok: false, error: "invalid-session" };
    const records = await (memoryManager.sessions.listDisplayedScheduleRuns?.(sessionId)
      ?? memoryManager.sessions.listScheduleRunRecords(sessionId));
    const recordedIds = new Set(records.map(({ run }) => run.routineId));
    const runnableRoutineIds = routinesStore?.list()
      .filter(({ id, targetSessionId }) => recordedIds.has(id) && targetSessionId === sessionId)
      .map(({ id }) => id) ?? [];
    return { ok: true, records, runnableRoutineIds };
  });

  handleCall(ROUTINES.remove, ["id"], async ({ id }: { id?: unknown }) => {
    if (!routinesStore) return { ok: false, error: "no-store" };
    if (typeof id !== "string") return { ok: false, error: "invalid-input" };
    try {
      const ok = await removeRoutineWithRuns(
        {
          routinesStore,
          memoryManager,
          endSessionScope: async (sessionId) => {
            const { endSessionScopedPermissions } = await import("../../permissions/session-scope-end.js");
            endSessionScopedPermissions(sessionId, deps.conversationLoop.permissionManager);
          },
        },
        id,
      );
      return { ok };
    } catch (error) {
      if (error instanceof AttachedTemplateRoutineError) return { ok: false, error: error.code };
      throw error;
    }
  });

  handleCall(ROUTINES.triggerNow, ["id", "expectedChatId"], async ({ id, expectedChatId }: { id?: unknown; expectedChatId?: unknown }) => {
    if (!routinesStore) return { ok: false, error: "no-store" };
    if (!routinesScheduler) return { ok: false, error: "no-scheduler" };
    if (typeof id !== "string" || (expectedChatId !== undefined && !isValidSessionId(expectedChatId))) return { ok: false, error: "invalid-input" };
    // Use scheduler dispatch so manual triggers preserve persistence and dedup semantics.
    const dispatched = await routinesScheduler.dispatchNow(id, expectedChatId);
    if (dispatched === "plugins-missing") return { ok: false, error: "plugins-missing" };
    if (dispatched === "paused") return { ok: false, error: "paused" };
    if (dispatched === "orphaned") return { ok: false, error: "orphaned" };
    if (!dispatched) return { ok: false, error: "routine-not-found" };
    return { ok: true };
  });

  handleCall(ROUTINES.pendingResults, [], async () => {
    if (!routinesStore) return [];
    const pending = () => routinesStore.list()
      .filter((routine) => routine.execution !== "template-run" && routine.lastFiredAt && routine.lastResultAcknowledgedAt !== routine.lastFiredAt);
    if (!pending().length) return [];
    await ensureSuggestionsSession(memoryManager);
    // Acknowledgement or deletion during the touch must win over this snapshot.
    const results: RoutineFiredPayload[] = [];
    for (const routine of pending()) {
      const firedAt = routine.lastFiredAt!;
      const title = routine.title ?? routine.notificationTitle ?? routine.id.slice(0, 8);
      const result: RoutineFiredPayload = {
        id: routine.id,
        trigger: routine.trigger,
        execution: routine.execution,
        firedAt,
        title,
        summary: "",
      };
      if (routine.execution === "llm-session" && routine.lastRoutineSessionId) {
        const session = memoryManager.sessions
          .listSessionsByRoutine(routine.id)
          .find((candidate) => candidate.id === routine.lastRoutineSessionId);
        if (session) {
          result.routineSessionId = session.id;
          result.summary = session.preview;
        }
      }
      results.push(result);
    }
    return results;
  });

  handleCall(ROUTINES.acknowledgeResult, ["routineId", "firedAt"], async ({ routineId, firedAt }: { routineId: string; firedAt: string }) => {
    if (!routinesStore) return { ok: false, error: "no-store" };
    const updated = await routinesStore.acknowledgeResult(routineId, firedAt);
    if (!updated) return { ok: false, error: "routine-not-found" };
    return { ok: true };
  });

  handleCall(ROUTINES.acknowledgeFailure, ["routineId", "failureFiredAt"], async ({ routineId, failureFiredAt }: { routineId?: unknown; failureFiredAt?: unknown }) => {
    if (typeof routineId !== "string" || typeof failureFiredAt !== "string") return { ok: false, error: "invalid-input" };
    if (!routinesStore) return { ok: false, error: "no-store" };
    const outcome = await routinesStore.acknowledgeFailure(routineId, failureFiredAt);
    if (outcome === "not-found") return { ok: false, error: "routine-not-found" };
    // A newer failure replaced the one the user saw; the card re-lists on the change signal and shows that one instead.
    if (outcome === "stale") return { ok: false, error: "routine-failure-stale" };
    return { ok: true };
  });

  // Which fields the page named is judged in main: a field sent as undefined does not cross.
  const add = commands.command(ROUTINES.add, async ({ input, record }: { input: Omit<AddRoutineInput, "createdBy">; record?: SecuritySettingsDecision }) => {
    if (!routinesStore) return { ok: false, error: "no-store" };
    // Every new item belongs to a project; the panel passes the active one.
    if (typeof input.projectRoot !== "string" || !input.projectRoot.trim()) return { ok: false, error: "project-required" };
    const fields = input as unknown as Record<string, unknown>;
    if (!hasValidFieldTypes(fields, false) || !hasValidAddFields(fields)) return { ok: false, error: "invalid-input" };
    // Store the authorized root's stored spelling, so a case or symlink spelling of the same folder never keys a second project.
    const resolved = resolveAuthorizedWorkspaceProject(input.projectRoot);
    if (!resolved.authorized || !resolved.project) return { ok: false, error: "invalid-input" };
    const projectRoot = resolved.project.projectRoot;
    if (input.targetSessionId !== undefined) {
      if (!isValidSessionId(input.targetSessionId)) return { ok: false, error: "invalid-input" };
      const linkError = chatLinkError(input.targetSessionId, projectRoot);
      if (linkError) return { ok: false, error: linkError };
    }
    try {
      // The renderer form is the user's own action; only the host's tool path may record an agent as creator.
      const typed = ownerTypedPrompt(record, { channel: ROUTINES.add, payload: input.prePrompt });
      const addInput = { ...input, projectRoot, createdBy: "user" as const };
      const routine = await (typed ? routinesStore.add(addInput, undefined, true) : routinesStore.add(addInput));
      return { ok: true, routine };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle(ROUTINES.add, (e, input: unknown, ownerTyped?: unknown) => {
    if (!admitHostRendererSender(e, ROUTINES.add)) return UNAUTHORIZED_FRAME;
    if (!isPlainRecord(input) || "attachmentId" in input) return { ok: false, error: "invalid-input" };
    const record = typeof input.prePrompt === "string"
      ? ownerTypedRecord(e, ownerTyped, { channel: ROUTINES.add, payload: input.prePrompt }) : undefined;
    return add({ input: input as unknown as Omit<AddRoutineInput, "createdBy">, record });
  });

  const update = commands.command(ROUTINES.update, async ({ id, patch, record }: { id: string; patch: RoutineEditPatch; record?: SecuritySettingsDecision }) => {
    if (!routinesStore) return { ok: false, error: "no-store" };
    if (!hasValidFieldTypes(patch as Record<string, unknown>, true)) return { ok: false, error: "invalid-input" };
    if (patch.changesProjectFiles !== undefined && typeof patch.changesProjectFiles !== "boolean") return { ok: false, error: "invalid-input" };
    const target = (patch as Record<string, unknown>).targetSessionId;
    if (target !== undefined && target !== null && !isValidSessionId(target)) return { ok: false, error: "invalid-input" };
    if (typeof target === "string") {
      const item = routinesStore.list().find((r) => r.id === id);
      if (!item) return { ok: false, error: "routine-not-found" };
      const linkError = chatLinkError(target, item.projectRoot);
      if (linkError) return { ok: false, error: linkError };
    }
    try {
      const typed = ownerTypedPrompt(record, { channel: ROUTINES.update, payload: { id, prompt: patch.prePrompt } });
      const routine = await (typed ? routinesStore.edit(id, patch, undefined, true) : routinesStore.edit(id, patch));
      return routine ? { ok: true, routine } : { ok: false, error: "routine-not-found" };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle(ROUTINES.update, (e, id: unknown, patch: unknown, ownerTyped: unknown) => {
    if (!admitHostRendererSender(e, ROUTINES.update)) return UNAUTHORIZED_FRAME;
    if (typeof id !== "string" || !isPlainRecord(patch) || "execution" in patch || "attachmentId" in patch) return { ok: false, error: "invalid-input" };
    const record = typeof patch.prePrompt === "string"
      ? ownerTypedRecord(e, ownerTyped, { channel: ROUTINES.update, payload: { id, prompt: patch.prePrompt } }) : undefined;
    return update({ id, patch: patch as RoutineEditPatch, record });
  });

  // Pause and resume from the panel are the user's own actions: they apply at once, with no confirmation.
  for (const [channel, apply] of [
    [ROUTINES.pause, (id: string) => routinesStore?.pause(id, "user")],
    [ROUTINES.resume, (id: string) => routinesStore?.resume(id)],
  ] as const) {
    handleCall(channel, ["id"], async ({ id }: { id?: unknown }) => {
      if (!routinesStore) return { ok: false, error: "no-store" };
      if (typeof id !== "string") return { ok: false, error: "invalid-input" };
      const routine = await apply(id);
      return routine ? { ok: true, routine } : { ok: false, error: "routine-not-found" };
    });
  }

  handleCall(ROUTINES.listOccurrences, ["query"], async ({ query }: { query?: unknown }): Promise<RoutineOccurrencesResult> => {
    const q = (query && typeof query === "object" ? query : {}) as Record<string, unknown>;
    const from = typeof q.from === "string" ? Date.parse(q.from) : Number.NaN;
    const to = typeof q.to === "string" ? Date.parse(q.to) : Number.NaN;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_OCCURRENCE_RANGE_MS) {
      return { ok: false, error: "invalid-range" };
    }
    if (!routinesStore) return { ok: true, occurrences: [], runs: [], running: [] };
    const projectRoot = projectRootFilter(q);
    const filter = projectRoot === undefined ? undefined : { projectRoot };
    const { routines } = await routinesStore.listScheduleDisplay(filter, { includeDismissed: true });
    const runs: RoutineRun[] = [];
    const sessionAvailability = new Map<string, boolean>();
    const sessionExists = (sessionId: string): boolean => {
      const cached = sessionAvailability.get(sessionId);
      if (cached !== undefined) return cached;
      const available = memoryManager.sessions.hasSessionTranscript(sessionId);
      sessionAvailability.set(sessionId, available);
      return available;
    };
    // Past runs include dismissed items: a completed one-shot is dismissed by its own fire and must stay on the grid.
    for (const routine of routines) {
      const inRange = (iso: string | undefined): iso is string => {
        const t = iso ? Date.parse(iso) : Number.NaN;
        return Number.isFinite(t) && t >= from && t < to;
      };
      const pastRun = (firedAt: string): RoutineRun => {
        const identity = { routineId: routine.id, firedAt };
        if (routine.lastFailure?.firedAt === firedAt) {
          return { ...identity, status: "failed", ...(routine.lastFailure.kind === "error" ? { reason: routine.lastFailure.reason } : {}) };
        }
        if (firedAt === routine.lastFiredAt && routine.lastSkippedReason === "chat-busy") {
          return { ...identity, status: "skipped", reason: { code: "chat-busy" } };
        }
        return { ...identity, status: "done" };
      };
      const seen = new Set<string>();
      const canOpenSession = (sessionId: string): boolean =>
        !(routine.orphanedAt && sessionId === routine.targetSessionId)
        && sessionExists(sessionId);
      for (const run of routine.runs ?? []) {
        if (!inRange(run.firedAt)) continue;
        const { sessionId, owningChatId, ...stored } = run;
        runs.push({
          ...stored,
          ...(sessionId !== undefined && canOpenSession(sessionId) ? { sessionId } : {}),
          ...(owningChatId === null || (owningChatId !== undefined && canOpenSession(owningChatId)) ? { owningChatId } : {}),
        });
        seen.add(run.firedAt);
      }
      if (routine.execution === "llm-session") {
        for (const session of memoryManager.sessions.listSessionsByRoutine(routine.id)) {
          if (!inRange(session.routineFiredAt) || seen.has(session.routineFiredAt)) continue;
          seen.add(session.routineFiredAt);
          runs.push({ ...pastRun(session.routineFiredAt), sessionId: session.id });
        }
      }
      // A failed run may have no session, and a notification item never has one.
      // A connected item's run is a turn in its chat, which 대화 열기 opens.
      if (!routine.lastTemplateSkip && inRange(routine.lastFiredAt) && !seen.has(routine.lastFiredAt)) {
        const chat = routine.targetSessionId && !routine.orphanedAt && canOpenSession(routine.targetSessionId) ? { sessionId: routine.targetSessionId } : {};
        runs.push({ ...pastRun(routine.lastFiredAt), ...chat });
      }
    }
    runs.sort((a, b) => a.firedAt.localeCompare(b.firedAt));
    // The runs in progress now, so a view opened mid-run shows them; later changes arrive as running events.
    const running = routinesScheduler?.runningNow() ?? [];
    return { ok: true, occurrences: listRoutineOccurrences(routines.filter(routine => !routine.dismissedAt), { from, to, now: Date.now() }), runs, running };
  });

}
