/** Prepare scheduling now, but start only after IPC listeners attach so overdue routines are not lost. */
import { captureRoutineRun } from "../../engine/routine-run-metrics.js";
import { runWithScheduledSkillEvidence, type ScheduledEvidence } from "../../memory/skill-memory-service.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { ROUTINES } from "../../shared/ipc-channels.js";
import { t } from "../../i18n/index.js";
import { createLogger } from "../../lib/logger.js";
import { errorMessage } from "../../shared/error-message.js";
import type { BootContext } from "../context.js";
import { stageInSuggestionsSession } from "../../main/suggestions-session.js";
import { fanOutToAllWindows } from "../../ipc/window-fanout.js";
import { hasCurrentSkillMemoryRoutineEvidence, sanitizeRoutineFailureReason } from "../../main/routines-store.js";
import { scheduleRunKey, type RoutineRecord, type RoutineRun, type RoutineRunOutcome, type RoutineRunMetrics } from "../../shared/routines-types.js";
import { wakeRoutineChat } from "../../main/app-state.js";
import { turnExtensionPolicyContext, withholdSessionAuthorityFor } from "../../shared/turn-extension-policy.js";
import { fireScheduledTemplate } from "../../main/routines-template-run.js";
import { mayFire } from "../../work-board/workflow/schedule-breaker.js";

const log = createLogger("ave");
const SCHEDULE_RUN_RECONCILE_LIMIT = 20;

export async function wireRoutinesScheduler(ctx: BootContext): Promise<void> {
  const { routinesScheduler, routineEngine, routinesStore, getMainWindow, notificationService, memoryManager } = ctx;
  const skillMemory = ctx.conversationLoop?.deps?.skillMemory;
  // Routine state is app-wide: every open main window shows it.
  const appWindows = () => ctx.host.desktop?.getAppWindows() ?? [getMainWindow()];
  routinesStore.changed.subscribe(() => {
    fanOutToAllWindows(appWindows(), ROUTINES.changed, undefined);
  });
  // Create and promote the Suggestions conversation in the same tick as each card send.
  const announce = (channel: string, payload: unknown): void => {
    stageInSuggestionsSession(memoryManager);
    fanOutToAllWindows(appWindows(), channel, payload);
  };

  const appendToChat = async (routine: RoutineRecord, target: string, run: RoutineRun): Promise<void> => {
    const appended = await memoryManager.sessions.appendScheduleRunRecord(
      target, routine.title ?? routine.notificationTitle ?? routine.id.slice(0, 8), run,
    );
    if (appended) fanOutToAllWindows(appWindows(), ROUTINES.changed, undefined);
  };
  const warnAppendFailure = (routine: RoutineRecord, err: unknown) => {
    log.warn("routine transcript record persist failed (%s): %s", routine.id, errorMessage(err));
  };
  const reconcile = async (routine: RoutineRecord): Promise<void> => {
    const target = routine.targetSessionId;
    if (!target || !routine.runs?.length) return;
    try {
      if (!memoryManager.sessions.hasSessionTranscript(target)) return;
      const recorded = new Set(memoryManager.sessions.listScheduleRunRecords(target).map((record) => record.id));
      for (const run of routine.runs.slice(-SCHEDULE_RUN_RECONCILE_LIMIT)) {
        if (run.sessionId && run.sessionId !== target) continue;
        if (recorded.has(scheduleRunKey(run.routineId, run.firedAt))) continue;
        await appendToChat(routine, target, run).catch((err) => warnAppendFailure(routine, err));
      }
    } catch (err) {
      warnAppendFailure(routine, err);
    }
  };
  const recordInChat = async (routine: RoutineRecord | null, firedAt: string): Promise<void> => {
    const target = routine?.targetSessionId;
    if (!routine || !target) return;
    const run = routine.runs?.find((row) => row.firedAt === firedAt);
    if (!run || (run.sessionId && run.sessionId !== target)) return;
    try {
      await appendToChat(routine, target, run);
    } catch (err) {
      warnAppendFailure(routine, err);
      const linked = routinesStore.list().find((item) => item.id === routine.id && item.targetSessionId === target);
      if (linked) await reconcile(linked);
    }
  };

  routinesScheduler.onSkipped(({ routine, firedAt }) => {
    void recordInChat(routine, firedAt);
  });

  // The failure card is also a persisted record, so it survives a restart; a persist error is logged, never turned into a fake success.
  const persistRunOutcome = async (
    routineId: string,
    firedAt: string,
    outcome: RoutineRunOutcome,
    metrics: RoutineRunMetrics,
    sessionId?: string,
  ): Promise<RoutineRecord | null> => {
    try {
      const updated = await routinesStore.recordRunOutcome(routineId, firedAt, outcome, metrics, sessionId);
      if (!updated) log.warn("routines llm-session outcome persist failed: routine not found (%s)", routineId);
      return updated;
    } catch (err) {
      log.warn("routines llm-session outcome persist failed (%s): %s", routineId, (err as Error).message);
      return null;
    }
  };

  type RunResult = { summary: string; sessionId?: string; skipped?: "chat-busy"; failureReason?: string };
  // A connected schedule enters its chat: the open tile's normal turn path when one holds it, otherwise a headless routine loop that loads
  // the chat under the unattended routine policy. Either way the turn does not inherit what the chat's earlier turns were allowed for
  // this session (permission tree, "Delegated work"); the host sets that here, never from model or tool input.
  // The chat's session is also withheld by id for as long as the wake runs, for lookups outside the turn's async context; every
  // exit (done, thrown, aborted, skipped) releases it.
  const runConnected = async (routine: RoutineRecord, targetSessionId: string, firedAt: string, title: string): Promise<RunResult> => {
    const release = withholdSessionAuthorityFor(targetSessionId);
    try {
      return await wakeConnected(routine, targetSessionId, firedAt, title);
    } finally {
      release();
    }
  };
  const wakeConnected = (routine: RoutineRecord, targetSessionId: string, firedAt: string, title: string): Promise<RunResult> => {
    const inherited = turnExtensionPolicyContext.getStore();
    return turnExtensionPolicyContext.run(Object.freeze({
      ...inherited,
      allowExternalHooks: inherited?.allowExternalHooks ?? true,
      remoteControllerAuthority: undefined,
      withholdSessionAuthority: true,
    }), async (): Promise<RunResult> => {
      const prompt = routine.prePrompt ?? "";
      const displayText = t("be_boot.routineWakeNote", { title, prompt });
      const live = await wakeRoutineChat(targetSessionId, { input: prompt, displayText });
      if (live.status === "ran") return { summary: "", sessionId: targetSessionId };
      if (live.status === "failed") return { summary: "", sessionId: targetSessionId, failureReason: live.reason };
      if (live.status === "busy") return { summary: "", skipped: "chat-busy" };
      return routineEngine.runRoutine({
        id: routine.id,
        trigger: routine.trigger,
        prePrompt: prompt,
        title: routine.title,
        scope: routine.scope,
        firedAt,
        targetSessionId,
        displayText,
      });
    });
  };

  routinesScheduler.onLlmSession(({ routine }) => {
    // Routine loops are isolated but persist through the normal session repository.
    void (async () => {
      const firedAt = routine.lastFiredAt ?? new Date().toISOString();
      const title = routine.title ?? routine.notificationTitle ?? routine.id.slice(0, 8);
      const target = routine.targetSessionId;
      // The chat was deleted without the delete reaching this item (its metadata or its transcript is gone; the chat list needs both):
      // it becomes 대화 없음 and runs nowhere else, rather than being skipped as busy on every fire.
      if (target !== undefined && (!memoryManager.sessions.loadSessionMetadata(target) || !memoryManager.sessions.hasSessionTranscript(target))) {
        try {
          await routinesStore.markOrphaned(target);
        } catch (err) {
          log.warn("routines connected chat orphan persist failed (%s): %s", routine.id, (err as Error).message);
        }
        return;
      }

      // Emit running state immediately; completed events add the routine session id.
      routinesScheduler.markRunning(routine.id, firedAt);
      try {
        announce(ROUTINES.runningStarted, {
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
      const run = () => target !== undefined
        ? runConnected(routine, target, firedAt, title)
        : routineEngine.runRoutine({
          id: routine.id,
          trigger: routine.trigger,
          prePrompt: routine.prePrompt ?? "",
          title: routine.title,
          scope: routine.scope,
          firedAt,
        });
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
          const updated = await routinesStore.update(routine.id, { lastRoutineSessionId: routineSessionId });
          if (!updated) log.warn("routines llm-session session id persist failed: routine not found (%s)", routine.id);
        } catch (err) {
          log.warn("routines llm-session session id persist failed (%s): %s", routine.id, errorMessage(err));
        }
      }
      if (runFailure !== undefined) {
        const reason = sanitizeRoutineFailureReason(runFailure);
        log.warn("routines llm-session run failed: %s", reason);
        try {
          announce(ROUTINES.failed, {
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
          const updated = await routinesStore.markChatBusy(routine.id, firedAt, target);
          if (target && updated?.targetSessionId === target) await recordInChat(updated, firedAt);
        } catch (err) {
          log.warn("routines chat-busy skip persist failed (%s): %s", routine.id, (err as Error).message);
        }
        return;
      }
      const outcome: RoutineRunOutcome = runFailure === undefined ? { ok: true } : { ok: false, kind: "error", reason: runFailure };
      const metrics = captured.metrics();
      const committed = await persistRunOutcome(
        routine.id, firedAt,
        outcome, metrics, routineSessionId ?? captured.sessionId() ?? target,
      );
      if (target && committed?.targetSessionId === target) await recordInChat(committed, firedAt);
      const summary = runSummary;
      // Allow-list event fields; spreading the routine could expose private content.
      try {
        announce(ROUTINES.fired, {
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
    })();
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
  routinesScheduler.onNotification(({ routine }) => {
    const startedAt = new Date().toISOString();
    const started = performance.now();
    try {
      notificationService.fire({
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
        announce(ROUTINES.fired, {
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
  // Recover outcomes committed before a prior process could append to the chat.
  for (const routine of routinesStore.list()) await reconcile(routine);
}
