// One driver per chat group reclaims a released turn lease while its goal is running and budget remains; no timer or polling.
import { unreadSettingsPath } from "../data/settings-read-state.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { canReviveSessionGoal, type SessionGoal, type SessionGoalPauseReason } from "../shared/session-goal.js";
import type { SessionGoalStore } from "./session-goal-store.js";
import type { ConversationActivityCoordinator } from "../engine/conversation-activity-coordinator.js";
import type { PlatformConversationEvent } from "../engine/conversation-platform-protocol.js";
import type { TurnFailureCategory } from "../shared/turn-failure-categories.js";
import { createLogger } from "../lib/logger.js";
import { t } from "../i18n/index.js";
const log = createLogger("ave");

export interface SessionGoalRevivalDeps {
  goals: SessionGoalStore;
  activity: ConversationActivityCoordinator;
  // The session this group's conversation loop is holding right now.
  currentSessionId: () => string;
  // False once this group can no longer own a turn — it was released, or the window that renders it is gone. A goal must not resurrect a conversation nobody is looking at.
  isAttached: () => boolean;
  // This group's turn/mutation lease state.
  isBusy: () => boolean;
  // The conversation loop's own in-flight turn, independent of the lease.
  hasActiveTurn: () => boolean;
  // Acquire this group's turn lease and run `body` under it, or answer `null` when the lease is already held.
  tryTakeTurn: (body: (signal: AbortSignal) => Promise<void>) => Promise<void> | null;
  // Send one revival turn to the provider. The signal is that of the lease, so Stop also ends a turn that is still being prepared.
  runTurn: (turn: { input: string; displayText: string }, signal: AbortSignal) => Promise<void>;
}

// The text the model receives. The goal is restated every round because the conversation it is restated into may have been compacted since the round
// that set it, and the round/ceiling numbers are included so the model can see how much budget its own pace is spending.
function sessionGoalRevivalInput(goal: SessionGoal): string {
  return t("be_sessionGoalRevival.input", {
    goal: goal.text,
    round: goal.round,
    ceiling: goal.ceiling,
  });
}

// The one-line note the transcript shows in place of the revival input.
function sessionGoalRevivalNote(goal: SessionGoal): string {
  return t("be_sessionGoalRevival.note", { round: goal.round, ceiling: goal.ceiling });
}

export interface SessionGoalRevival {
  // Every event of the chat's turns: how the last one ended decides whether the goal goes on.
  observe: (event: PlatformConversationEvent) => void;
  // Re-evaluate whether this group owes the goal another turn. Called when a turn lease is released and when the goal itself changes — a resume while the
  // session is idle has no turn to follow, so it has to be its own trigger or the button does nothing.
  reviveIfDue: () => void;
}

// Continued turns in a row that call no tool before the goal pauses.
const IDLE_ROUNDS = 2;

export function createSessionGoalRevival(deps: SessionGoalRevivalDeps): SessionGoalRevival {
  let continuing = false;
  let pausing = false;
  let idle = { sessionId: "", rounds: 0 };
  let turn: { continued: boolean; usedTool: boolean; failed?: TurnFailureCategory } | undefined;

  // Reads each ended turn once. An error that the retries of the turn did not solve would meet the next round too, whoever sent the message.
  const reasonToPause = (sessionId: string): SessionGoalPauseReason | undefined => {
    const ended = turn;
    turn = undefined;
    if (ended === undefined) return undefined;
    if (ended.failed !== undefined) return ended.failed === "rate-limit" ? "usage-limit" : "error";
    const before = idle.sessionId === sessionId ? idle.rounds : 0;
    idle = { sessionId, rounds: ended.continued && !ended.usedTool ? before + 1 : 0 };
    return idle.rounds >= IDLE_ROUNDS ? "no-progress" : undefined;
  };

  const eligible = (sessionId: string): SessionGoal | null | undefined => {
    if (sessionId.length === 0 || !deps.isAttached() || unreadSettingsPath() !== undefined) return null;
    let goal: SessionGoal | null;
    try {
      goal = deps.goals.get(sessionId);
    } catch {
      log.warn("Session goal unavailable, deferring revival");
      return undefined;
    }
    if (goal === null || !canReviveSessionGoal(goal)) return null;
    return goal;
  };

  const revive = async (sessionId: string, signal: AbortSignal): Promise<void> => {
    // Re-checked INSIDE the lease. Between the settle and the lease being granted, the user may have sent a turn, switched the tile to another conversation,
    // closed it, or told the goal to stop — and each of those has to win over a revival that was decided a moment earlier.
    if (deps.currentSessionId() !== sessionId) return;
    if (deps.hasActiveTurn()) return;
    if (!eligible(sessionId)) return;
    // Spent BEFORE the turn runs: a revival that fails still consumed its round.
    const spent = await deps.goals.recordRevival(sessionId);
    // Like the next message of the chat, it takes over nothing from the run that has just ended.
    continuing = true;
    const own: NonNullable<typeof turn> = { continued: true, usedTool: false };
    turn = own;
    try {
      await turnExtensionPolicyContext.exit(() => deps.runTurn({
        input: sessionGoalRevivalInput(spent),
        displayText: sessionGoalRevivalNote(spent),
      }, signal));
    } catch (error) {
      own.failed ??= "internal";
      throw error;
    } finally {
      continuing = false;
    }
  };

  return {
    observe: (event) => {
      if (event.kind === "turn.started" && !continuing) turn = { continued: false, usedTool: false };
      else if (event.kind === "tool.started" && turn) turn.usedTool = true;
      else if (event.kind === "turn.error" && turn) turn.failed = event.failure?.category ?? "internal";
    },
    reviveIfDue: () => {
      if (pausing || deps.isBusy() || deps.hasActiveTurn()) return;
      const sessionId = deps.currentSessionId();
      if (deps.isAttached() && deps.goals.hasPendingStop(sessionId, deps.activity)) {
        turn = undefined;
        idle = { sessionId, rounds: 0 };
        pausing = true;
        void deps.goals.pauseAfterStop(sessionId, deps.activity).catch(() => {
          log.warn("Session goal still unavailable after Stop");
        }).finally(() => { pausing = false; });
        return;
      }
      const goal = eligible(sessionId);
      // A transient failure must not consume a pending pause from the ended turn.
      if (goal === undefined) return;
      const reason = reasonToPause(sessionId);
      if (goal === null) return;
      if (reason !== undefined) {
        idle = { sessionId, rounds: 0 };
        pausing = true;
        void deps.goals.pause(sessionId, reason).catch((error: unknown) => {
          log.warn("session-goal pause failed: %s", (error as Error).message);
        }).finally(() => { pausing = false; });
        return;
      }
      const lease = deps.tryTakeTurn((signal) => revive(sessionId, signal));
      // A rejected revival must not take the process down with it: the goal keeps its spent round, and the lease's own settle pauses it.
      lease?.catch((err: unknown) => {
        log.warn("session-goal revival turn failed: %s", (err as Error).message);
      });
    },
  };
}
