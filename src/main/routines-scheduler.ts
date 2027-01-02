// Cron schedules use wall-clock evaluation rather than advancing a stored timestamp; deduplicate each routine per minute.
import type { RoutineFireOptions, RoutinesStore, RoutineRecord, TemplateRoutineFire } from "./routines-store.js";
import { isOneShotSpent } from "../routines/schedule-advance.js";
import { matchesCron } from "../routines/cron-evaluator.js";
import { createLogger } from "../lib/logger.js";
import type { PowerMonitorLike } from "./idle-scheduler.js";
const log = createLogger("ave");

interface RoutineFiredEvent {
  routine: RoutineRecord;
}

export type LlmSessionHandler = (event: RoutineFiredEvent) => void;
export type NotificationHandler = (event: RoutineFiredEvent) => void;

const POLL_INTERVAL_MS = 30_000;

// Build a UTC ISO minute string used as a persistent dedup key for cron routines. Format: "YYYY-MM-DDTHH:MMZ" (always UTC, no seconds).
function minuteKeyUTC(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes()),
  ).toISOString().slice(0, 16) + "Z";
}

class PausedOneShotMissObserver {
  private enabled = false;
  private pending = false;
  private rerunAt: Date | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(private readonly store: RoutinesStore) {}

  start(): void {
    this.enabled = true;
  }

  async stop(): Promise<void> {
    this.enabled = false;
    this.rerunAt = undefined;
    await this.inFlight;
  }

  readonly observe = (now = new Date()): void => {
    if (!this.enabled) return;
    if (this.pending) {
      // A later deadline observed in this batch still counts if the clock rolls back.
      if (!this.rerunAt || now > this.rerunAt) this.rerunAt = now;
      return;
    }
    this.pending = true;
    // A rollback before any observation or Resume sees the deadline leaves no miss to record.
    this.inFlight = this.store.recordPausedOneShotMisses(now, () => {
      this.pending = false;
      const rerunAt = this.rerunAt;
      this.rerunAt = undefined;
      // The file queue runs this follow-up after the current transaction.
      if (rerunAt) this.observe(rerunAt);
    }).catch((err) => log.warn("could not record missed routines: %s", (err as Error).message));
  };
}

export class RoutinesScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly llmHandlers = new Set<LlmSessionHandler>();
  private readonly skippedHandlers = new Set<(event: RoutineFiredEvent & { firedAt: string }) => void>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private readonly templateRunHandlers = new Set<(event: TemplateRoutineFire) => void>();
  private inFlight = false;
  private readonly missObserver: PausedOneShotMissObserver;
  // routineId → firedAt of each LLM run in progress, so a view opened mid-run can show it without having seen the start event.
  private readonly runningRuns = new Map<string, string>();

  constructor(
    private readonly store: RoutinesStore,
    private readonly getInstalledPluginIds: () => Promise<readonly string[]>,
    private readonly powerMonitor?: Pick<PowerMonitorLike, "on" | "removeListener">,
  ) {
    this.missObserver = new PausedOneShotMissObserver(store);
  }

  start(): void {
    if (this.timer) return;
    this.missObserver.start();
    this.timer = setInterval(this.tick, POLL_INTERVAL_MS);
    if (typeof (this.timer as { unref?: () => void }).unref === "function") {
      (this.timer as { unref: () => void }).unref();
    }
    this.powerMonitor?.on("resume", this.observeWake);
    this.tick();
  }

  stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.powerMonitor?.removeListener?.("resume", this.observeWake);
    }
    return this.missObserver.stop();
  }

  private readonly observeWake = (): void => {
    this.missObserver.observe();
  };

  private readonly tick = (): void => {
    this.missObserver.observe();
    if (this.inFlight) return;
    this.inFlight = true;
    void this.checkAndFire()
      .catch((err) => log.warn("routine scan error: %s", (err as Error).message))
      .finally(() => {
        this.inFlight = false;
      });
  };

  onLlmSession(handler: LlmSessionHandler): () => void {
    this.llmHandlers.add(handler);
    return () => this.llmHandlers.delete(handler);
  }

  onSkipped(handler: (event: RoutineFiredEvent & { firedAt: string }) => void): () => void {
    this.skippedHandlers.add(handler);
    return () => this.skippedHandlers.delete(handler);
  }
onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onTemplateRun(handler: (event: TemplateRoutineFire) => void): () => void {
    this.templateRunHandlers.add(handler);
    return () => this.templateRunHandlers.delete(handler);
  }

  // Visible for tests — invoke a single polling pass to verify firing behaviour without waiting for the 30s interval.
  async checkAndFire(): Promise<void> {
    const now = new Date();
    await this.store.reloadIfNeeded();
    const active = this.store.listActive();
    for (const routine of active) {
      try {
        const due = this.isDue(routine, now);
        if (!due) continue;
        const missingPluginIds = await this.getMissingPluginIds(routine);
        if (this.areAllPluginsMissing(routine, missingPluginIds)) {
          await this.skipMissingPlugins(routine, missingPluginIds, now, true);
          continue;
        }
        if (routine.schedule?.repeat?.kind === "cron") {
          // Persist the dedup key before firing so that a crash/restart mid-dispatch does not re-fire in the same minute.
          const currentMinuteUTC = minuteKeyUTC(now);
          await this.store.update(routine.id, { lastFiredMinuteUTC: currentMinuteUTC });
        }
        await this.registerAndDispatch(routine, missingPluginIds, { scheduled: true });
      } catch (err) {
        // One bad routine must not stall all remaining routines in this tick.
        log.warn("routine tick error (id=%s): %s", routine.id, (err as Error).message);
      }
    }
  }

  markRunning(routineId: string, firedAt: string): void {
    this.runningRuns.set(routineId, firedAt);
  }

  markStopped(routineId: string): void {
    this.runningRuns.delete(routineId);
  }

  runningNow(): Array<{ routineId: string; firedAt: string }> {
    return [...this.runningRuns].map(([routineId, firedAt]) => ({ routineId, firedAt }));
  }

  private isDue(routine: RoutineRecord, now: Date): boolean {
    if (routine.trigger !== "schedule") return false;
    if (routine.pausedAt || routine.orphanedAt || routine.chatDeletionStatus) return false;
    const schedule = routine.schedule;
    if (!schedule) return false;

    const repeat = schedule.repeat;
    if (isOneShotSpent(routine, now.getTime())) return false;

    // Cron expression: match current minute using persistent dedup key.
    if (repeat?.kind === "cron") {
      const currentMinuteUTC = minuteKeyUTC(now);
      // Persistent dedup: skip if this minute was already fired (survives restarts).
      if (routine.lastFiredMinuteUTC === currentMinuteUTC) return false;
      if (routine.lastSkippedMinuteUTC === currentMinuteUTC) return false;
      return matchesCron(repeat.expression, now);
    }

    // All other kinds: compare next-fire `at` vs now.
    if (!schedule.at) return false;
    const at = new Date(schedule.at).getTime();
    return Number.isFinite(at) && at <= now.getTime();
  }

  // Manual triggers share scheduled execution, persistence, deduplication, and fired-event delivery.
  async dispatchNow(routineId: string, expectedChatId?: string): Promise<boolean | "plugins-missing" | "paused" | "orphaned"> {
    await this.store.reloadIfNeeded();
    const routine = this.store.list().find((r) => r.id === routineId && (!r.dismissedAt || r.targetSessionId));
    if (!routine || (expectedChatId !== undefined && expectedChatId !== routine.targetSessionId)) return false;
    if (routine.chatDeletionStatus) return false;
    // A paused item runs only after the user resumes it.
    if (routine.pausedAt) return "paused";
    // A 대화 없음 item runs only after the user relinks or unlinks it.
    if (routine.orphanedAt) return "orphaned";
    const missingPluginIds = await this.getMissingPluginIds(routine);
    if (this.areAllPluginsMissing(routine, missingPluginIds)) {
      const skipped = await this.skipMissingPlugins(routine, missingPluginIds, new Date(), false, expectedChatId);
      return skipped || expectedChatId === undefined ? "plugins-missing" : false;
    }
    const manualMinuteUTC = routine.schedule?.repeat?.kind === "cron" ? minuteKeyUTC(new Date()) : undefined;
    return this.registerAndDispatch(routine, missingPluginIds, { expectedChatId, manualMinuteUTC });
  }

  private async skipMissingPlugins(routine: RoutineRecord, missingPluginIds: string[], now: Date, scheduled = false, expectedChatId?: string): Promise<boolean> {
    const firedAt = now.toISOString();
    const minuteUTC = routine.schedule?.repeat?.kind === "cron" ? minuteKeyUTC(now) : undefined;
    const updated = await this.store.markPluginsMissing(routine.id, missingPluginIds, firedAt, minuteUTC, scheduled, expectedChatId);
    if (updated) this.dispatch(this.skippedHandlers, updated);
    return updated !== null;
  }
private async getMissingPluginIds(routine: RoutineRecord): Promise<string[]> {
    const scope = routine.scope?.pluginIds;
    if (routine.trigger !== "schedule" || routine.execution !== "llm-session" || scope?.mode !== "allow" || scope.ids.length === 0) return [];
    const installed = new Set(await this.getInstalledPluginIds());
    return [...new Set(scope.ids)].filter((id) => !installed.has(id));
  }

  private areAllPluginsMissing(routine: RoutineRecord, missing: string[]): boolean {
    const scope = routine.scope?.pluginIds;
    return missing.length > 0 && scope?.mode === "allow" && scope.ids.every((id) => missing.includes(id));
  }

  private async registerAndDispatch(routine: RoutineRecord, missingPluginIds: string[], options?: RoutineFireOptions): Promise<boolean> {
    if (routine.execution === "template-run") {
      const fire = await this.store.registerTemplateFire(routine.id, options);
      if (!fire) return false;
      this.dispatch(this.templateRunHandlers, fire);
      return true;
    }
    const updated = await this.store.markFired(routine.id, missingPluginIds, options);
    if (!updated) return false;
    this.dispatch(updated.execution === "llm-session" ? this.llmHandlers : this.notificationHandlers, { routine: updated });
    return true;
  }

  private dispatch<T extends RoutineFiredEvent>(handlers: Set<(event: T) => void>, event: T): void {
    for (const h of handlers) {
      try {
        h(event);
      } catch (err) {
        log.warn("routine handler threw: %s", (err as Error).message);
      }
    }
  }
}
