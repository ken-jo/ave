import { deliverNotice } from "../desktop-loopback.js";
/** Prepare scheduling now, but start only after IPC listeners attach so overdue routines are not lost. */
import { captureRoutineRun } from "../../engine/routine-run-metrics.js";
import { runWithScheduledSkillEvidence, type ScheduledEvidence } from "../../memory/skill-memory-service.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { PERMISSIONS, ROUTINES } from "../../shared/ipc-channels.js";
import { t } from "../../i18n/index.js";
import { createLogger } from "../../lib/logger.js";
import { errorMessage } from "../../shared/error-message.js";
import type { BootContext } from "../context.js";
import { stageInSuggestionsSession } from "../../main/suggestions-session.js";
import { fanOutToAllWindows } from "../../ipc/window-fanout.js";
import { hasCurrentSkillMemoryRoutineEvidence, sanitizeRoutineFailureReason, savedOwnAddressesOf, type RoutineChatDelivery } from "../../main/routines-store.js";
import { scheduleRunKey, type RoutineRecord, type RoutineRun, type RoutineRunOutcome, type RoutineRunMetrics } from "../../shared/routines-types.js";
import { wakeRoutineChat } from "../../main/app-state.js";
import { turnExtensionPolicyContext, withholdSessionAuthorityFor } from "../../shared/turn-extension-policy.js";
import { fireScheduledTemplate } from "../../main/routines-template-run.js";
import { mayFire } from "../../work-board/workflow/schedule-breaker.js";

const log = createLogger("ave");

export async function wireRoutinesScheduler(ctx: BootContext): Promise<void> {
  const { routinesScheduler, routineEngine, routinesStore, getMainWindow, notificationService, memoryManager } = ctx;
  const skillMemory = ctx.conversationLoop?.deps?.skillMemory;
  // Routine state is app-wide: every open main window shows it.
  const appWindows = () => ctx.host.desktop?.getAppWindows() ?? [getMainWindow()];
  routinesStore.changed.subscribe(() => {
    fanOutToAllWindows(appWindows(), ROUTINES.changed, undefined);
  });

  const appendToChat = async (title: string, run: RoutineRun): Promise<boolean> => {
    const target = run.owningChatId;
    if (!target || memoryManager.sessions.wasSessionDeleted(target)) return true;
    if (!memoryManager.sessions.hasSessionTranscript(target)) return false;
    const appended = await memoryManager.sessions.appendScheduleRunRecord(target, title, run);
    if (appended) fanOutToAllWindows(appWindows(), ROUTINES.changed, undefined);
    return appended || memoryManager.sessions.hasSessionTranscript(target) || memoryManager.sessions.wasSessionDeleted(target);
  };
  const warnAppendFailure = (id: string, err: unknown) => {
    log.warn("routine transcript record persist failed (%s): %s", id, errorMessage(err));
  };
  const reconcile = async (routine: RoutineRecord, pendingKeys: ReadonlySet<string>): Promise<void> => {
    const recordedByChat = new Map<string, Set<string>>();
    for (const run of routine.runs ?? []) {
      const target = run.owningChatId;
      if (!target) continue;
      const key = scheduleRunKey(run.routineId, run.firedAt);
      if (pendingKeys.has(key)) continue;
      try {
        let recorded = recordedByChat.get(target);
        if (!recorded) {
          if (!memoryManager.sessions.hasSessionTranscript(target)) continue;
          recorded = new Set(memoryManager.sessions.listScheduleRunRecords(target).map((record) => record.id));
          recordedByChat.set(target, recorded);
        }
        if (recorded.has(key)) continue;
        await appendToChat(routine.title ?? routine.notificationTitle ?? routine.id.slice(0, 8), run);
      } catch (err) {
        warnAppendFailure(routine.id, err);
      }
    }
  };
  const deliver = async ({ title, run }: RoutineChatDelivery, attempts: number): Promise<void> => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        if (!await appendToChat(title, run)) return;
        await routinesStore.acknowledgeChatDelivery(run.routineId, run.firedAt);
        return;
      } catch (err) {
        warnAppendFailure(run.routineId, err);
      }
    }
  };
  const recordInChat = async (id: string, firedAt: string): Promise<void> => {
    const pending = routinesStore.listPendingChatDeliveries().find(({ run }) => run.routineId === id && run.firedAt === firedAt);
    if (pending) await deliver(pending, 2);
  };

  routinesScheduler.onSkipped(({ routine, firedAt }) => {
    void recordInChat(routine.id, firedAt);
  });

  // The failure card is also a persisted record, so it survives a restart; a persist error is logged, never turned into a fake success.
  const persistRunOutcome = async (
    routineId: string,
    firedAt: string,
    outcome: RoutineRunOutcome,
    metrics: RoutineRunMetrics,
    sessionId: string | undefined,
    owningChatId: string | null,
    title: string,
  ): Promise<RoutineRecord | null> => {
    try {
      const updated = await routinesStore.recordRunOutcome(routineId, firedAt, outcome, metrics, sessionId, owningChatId, owningChatId ? title : undefined);
      if (owningChatId) await recordInChat(routineId, firedAt);
      return updated;
    } catch (err) {
      log.warn("routines llm-session outcome persist failed (%s): %s", routineId, (err as Error).message);
      return null;
    }
  };

  type RunResult = { summary: string; sessionId?: string; skipped?: "chat-busy"; failureReason?: string };
  // A connected schedule enters its chat: the open tile's normal turn path when one holds it, otherwise a headless routine loop that loads
  // the chat under the unattended routine policy. Where a window shows the chat, the task counts like the person's own message. Elsewhere the
  // turn does not inherit what the chat's earlier turns were allowed for this session (permission tree, "Templates and schedules"); the host
  // decides that here and in the chat's waker, never from model or tool input.
  const projectFilesOf = ({ id, projectRoot, changesProjectFiles }: RoutineRecord) => changesProjectFiles && projectRoot !== undefined
    ? { projectRoot, holds: () => routinesStore.changesProjectFiles(id, projectRoot) } : undefined;
  const runConnected = async (routine: RoutineRecord, targetSessionId: string, firedAt: string, title: string): Promise<RunResult> => {
    const inherited = turnExtensionPolicyContext.getStore();
    const projectFiles = projectFilesOf(routine);
    const policy = { ...inherited, allowExternalHooks: inherited?.allowExternalHooks ?? true, remoteControllerAuthority: undefined,
      scheduleOwnAddresses: { sessionId: targetSessionId, addresses: savedOwnAddressesOf(routine) } };
    // The chat's session is withheld by id as well for as long as the turn runs, for lookups outside its async context; every exit (done,
    // thrown, aborted) releases it.
    const withheld = async <T>(run: () => Promise<T>): Promise<T> => {
      const release = withholdSessionAuthorityFor(targetSessionId);
      try {
        fanOutToAllWindows(appWindows(), PERMISSIONS.configChanged, {});
        return await turnExtensionPolicyContext.run(Object.freeze({
          ...policy,
          withholdSessionAuthority: true,
          autonomousHostCommands: true,
          ...(projectFiles ? { scheduleFiles: Object.freeze({ ...projectFiles, sessionId: targetSessionId }) } : {}),
        }), run);
      } finally {
        release();
        fanOutToAllWindows(appWindows(), PERMISSIONS.configChanged, {});
      }
    };
    const prompt = routine.prePrompt ?? "";
    const displayText = t("be_boot.routineWakeNote", { title, prompt });
    const scope = routineEngine.resolveScope(routine.scope);
    const live = await turnExtensionPolicyContext.run(Object.freeze(policy), () => wakeRoutineChat(targetSessionId, { input: prompt, displayText, scope, withheld }));
    if (live.status === "ran") return { summary: "", sessionId: targetSessionId };
    if (live.status === "failed") return { summary: "", sessionId: targetSessionId, failureReason: live.reason };
    if (live.status === "busy") return { summary: "", skipped: "chat-busy" };
    if (!memoryManager.sessions.hasSessionTranscript(targetSessionId)) {
      return { summary: "", failureReason: "Linked conversation is unavailable" };
    }
    return withheld(() => routineEngine.runRoutine({
      id: routine.id,
      trigger: routine.trigger,
      prePrompt: prompt,
      title: routine.title,
      scope,
      firedAt,
      targetSessionId,
      displayText,
      ...(projectFiles ? { projectFiles } : {}),
    }));
  };

  const createScheduleChat = (routine: RoutineRecord, title: string): Promise<string> =>
    routinesStore.createScheduleChat(routine.id, async (chatId) => {
      if (!memoryManager.sessions.hasSessionTranscript(chatId)) await memoryManager.sessions.saveSession(chatId, []);
      const { projectRoot } = routine;
      await memoryManager.sessions.updateSessionMetadata(chatId, (current) => current ? undefined : {
        sessionKind: "main",
        title,
        ...(projectRoot ? { projectRoot } : {}),
      }, { projectRoot });
    });

  interface InitialScheduleRuns {
    chatId?: string;
    tail: Promise<void>;
  }

  const initialRuns = new Map<string, InitialScheduleRuns>();
  const runLlmSession = async (routine: RoutineRecord, initial?: InitialScheduleRuns): Promise<void> => {
    const firedAt = routine.lastFiredAt ?? new Date().toISOString();
    const title = routine.title ?? routine.notificationTitle ?? routine.id.slice(0, 8);
    let target = routine.targetSessionId ?? initial?.chatId;

    // Emit running state immediately; completed events add the routine session id.
    routinesScheduler.markRunning(routine.id, firedAt);
    try {
      await stageInSuggestionsSession(memoryManager);
      fanOutToAllWindows(appWindows(), ROUTINES.runningStarted, {
        routineId: routine.id,
        firedAt,
        title,
      });
    } catch {
      // non-fatal
    }

    let runSummary = "";
    let routineSessionId: string | undefined;
    let runFailure: string | undefined;
    let skipped = false;
    const ownerEvidence: ScheduledEvidence | undefined = skillMemory && routine.createdBy === "user" && !routine.source && routine.prePrompt && routine.projectRoot
      && hasCurrentSkillMemoryRoutineEvidence(routine, routine.skillMemoryOwnerPromptDigest, routine.projectRoot)
      ? { input: routine.prePrompt, projectRoot: routine.projectRoot, completionId: sha256Hex(JSON.stringify([routine.id, firedAt])) }
      : undefined;
    const run = async () => {
      if (target === undefined && initial) {
        target = await createScheduleChat(routine, title);
        initial.chatId = target;
      }
      if (target !== undefined) return runConnected(routine, target, firedAt, title);
      const projectFiles = projectFilesOf(routine);
      return routineEngine.runRoutine({
        id: routine.id,
        trigger: routine.trigger,
        prePrompt: routine.prePrompt ?? "",
        title: routine.title,
        scope: routine.scope,
        firedAt,
        ...(projectFiles ? { projectFiles } : {}),
        ownAddresses: savedOwnAddressesOf(routine),
      });
    };
    const captured = captureRoutineRun(() => ownerEvidence ? runWithScheduledSkillEvidence(ownerEvidence, run) : run());
    try {
      const runResult: RunResult = await captured.result;
      skipped = runResult.skipped !== undefined;
      runSummary = runResult.summary;
      routineSessionId = runResult.sessionId;
      runFailure = runResult.failureReason;
    } catch (err) {
      runFailure = errorMessage(err);
    }
    if (routineSessionId) {
      try {
        await routinesStore.update(routine.id, { lastRoutineSessionId: routineSessionId });
      } catch (err) {
        log.warn("routines llm-session session id persist failed (%s): %s", routine.id, errorMessage(err));
      }
    }
    if (runFailure !== undefined) {
      const reason = sanitizeRoutineFailureReason(runFailure);
      log.warn("routines llm-session run failed: %s", reason);
      try {
        await stageInSuggestionsSession(memoryManager);
        fanOutToAllWindows(appWindows(), ROUTINES.failed, {
          routineId: routine.id,
          error: reason,
        });
      } catch {
        // non-fatal
      }
    }
    routinesScheduler.markStopped(routine.id);
    try {
      fanOutToAllWindows(appWindows(), ROUTINES.runningFinished, routine.id);
    } catch {
      // non-fatal
    }
    // A busy chat took no turn: the fire is recorded as skipped, with no result card and no failure.
    if (skipped) {
      try {
        await routinesStore.markChatBusy(routine.id, firedAt, target ?? null, target ? title : undefined);
        await recordInChat(routine.id, firedAt);
      } catch (err) {
        log.warn("routines chat-busy skip persist failed (%s): %s", routine.id, (err as Error).message);
      }
      return;
    }
    const outcome: RoutineRunOutcome = runFailure === undefined ? { ok: true } : { ok: false, kind: "error", reason: runFailure };
    const metrics = captured.metrics();
    const committed = await persistRunOutcome(
      routine.id, firedAt,
      outcome, metrics, routineSessionId ?? captured.sessionId() ?? target, target ?? null, title,
    );
    const summary = runSummary;
    // Allow-list event fields; spreading the routine could expose private content.
    try {
      // Send and queue review in one turn once the Suggestions row is visible.
      await stageInSuggestionsSession(memoryManager);
      fanOutToAllWindows(appWindows(), ROUTINES.fired, {
        id: routine.id,
        trigger: routine.trigger,
        execution: routine.execution,
        firedAt,
        title,
        summary,
        ...(routineSessionId ? { routineSessionId } : {}),
      } satisfies import("../../shared/routines-types.js").RoutineFiredPayload);
    } catch (err) {
      log.warn("routines llm-session emit failed: %s", (err as Error).message);
    }
    if (committed && outcome.ok && ownerEvidence?.finished && ownerEvidence.sessionId === routineSessionId
      && routineSessionId && routine.skillMemoryOwnerPromptDigest) {
      void skillMemory?.queueUnattended({
        sessionId: routineSessionId, projectRoot: ownerEvidence.projectRoot, runKind: "scheduled",
        completionId: ownerEvidence.completionId, routineId: routine.id, routineDigest: routine.skillMemoryOwnerPromptDigest,
      });
    }
  };

  routinesScheduler.onLlmSession(({ routine }) => {
    const existing = initialRuns.get(routine.id);
    const needsChat = routine.trigger === "schedule" && routine.targetSessionId === undefined;
    // An unlinked fire after provisioning means the user unlinked or deleted that chat.
    const initial: InitialScheduleRuns | undefined = needsChat && (!existing || existing.chatId !== undefined)
      ? { tail: existing?.tail ?? Promise.resolve() }
      : existing;
    const run = () => runLlmSession(routine, initial).catch((err) => {
      log.warn("Scheduled conversation run failed: %s", errorMessage(err));
    });
    if (!initial) {
      void run();
      return;
    }
    // Fires admitted while the first chat is being created wait for its turn to finish.
    const completion = initial.tail.then(run).finally(() => {
      if (initialRuns.get(routine.id) === initial && initial.tail === completion) initialRuns.delete(routine.id);
    });
    initial.tail = completion;
    initialRuns.set(routine.id, initial);
  });
  routinesScheduler.onTemplateRun(fire => {
    const { routine } = fire;
    void fireScheduledTemplate(ctx, fire, mayFire).catch((error: unknown) => {
      log.warn("scheduled template dispatch failed (%s): %s", routine.id, sanitizeRoutineFailureReason((error as Error).message));
      if (routine.lastFiredAt) {
        void routinesStore.recordRunOutcome(routine.id, routine.lastFiredAt, { ok: false, kind: "error", reason: "run-state-unavailable" })
          .catch(() => log.warn("scheduled template outcome could not be stored (%s)", routine.id));
      }
    });
  });
  routinesScheduler.onNotification(async ({ routine }) => {
    const startedAt = new Date().toISOString();
    const started = performance.now();
    try {
      await deliverNotice(notificationService, {
        kind: "routine",
        title: routine.notificationTitle ?? routine.title ?? t("be_boot.routineNotificationFallbackTitle"),
        body: routine.notificationBody ?? "",
        contextRef: { routineId: routine.id },
      });
    } catch (err) {
      log.warn("routines notification emit failed: %s", (err as Error).message);
    }
    const durationMs = Math.max(0, performance.now() - started);
    void (async () => {
      // Allow-list fields so prompts and notification bodies cannot leak into events.
      try {
        const firedAt = routine.lastFiredAt ?? new Date().toISOString();
        const title = routine.title ?? routine.notificationTitle ?? routine.id.slice(0, 8);
        try {
          await routinesStore.recordNotificationRunMetrics(routine.id, firedAt, { startedAt, durationMs });
        } catch (err) {
          log.warn("routines notification metrics persist failed (%s): %s", routine.id, (err as Error).message);
        }
        await stageInSuggestionsSession(memoryManager);
        fanOutToAllWindows(appWindows(), ROUTINES.fired, {
          id: routine.id,
          trigger: routine.trigger,
          execution: routine.execution,
          firedAt,
          title,
          summary: "",
        } satisfies import("../../shared/routines-types.js").RoutineFiredPayload);
      } catch (err) {
        log.warn("routines notification fired emit failed: %s", (err as Error).message);
      }
    })();
  });
  // Pending deliveries survive routine deletion. Also reconcile older stored outcomes without a delivery entry.
  await routinesStore.recoverScheduleChatProvisioning();
  const pending = routinesStore.listPendingChatDeliveries();
  const pendingKeys = new Set(pending.map(({ run }) => scheduleRunKey(run.routineId, run.firedAt)));
  for (const delivery of pending) await deliver(delivery, 1);
  for (const routine of routinesStore.list()) await reconcile(routine, pendingKeys);
}
