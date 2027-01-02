// Persist every goal mutation and its revival counter in the session sidecar so restart cannot grant fresh budget.
import type { ConversationActivityCoordinator } from "../engine/conversation-activity-coordinator.js";
import { SessionSidecar, type SessionSidecarPersistence } from "./session-sidecar.js";
import {
  MAX_SESSION_GOAL_CHARS,
  SESSION_GOAL_CEILING,
  type SessionGoal,
  type SessionGoalPauseReason,
} from "../shared/session-goal.js";

type GoalActivity = Pick<ConversationActivityCoordinator, "beginSessionTransitionAdmission">;

// Stop of a person, at the desk or on the remote page. It also pauses the goal, which waits until the person resumes it. The admission is held
// meanwhile, so that the goal cannot go on between the end of the turn and the pause. `stop` answers whether it stopped anything.
export async function stopTurnAndGoal(
  goals: SessionGoalStore | undefined,
  sessionId: string,
  activity: GoalActivity,
  stop: () => boolean | Promise<boolean>,
  settled?: () => Promise<void>,
): Promise<boolean> {
  // Stop must still interrupt and settle the turn if the goal cannot be read
  // or paused. Keep admission closed until both operations have settled.
  const admission = goals ? activity.beginSessionTransitionAdmission() : null;
  try {
    const requested = stop();
    const stopped = typeof requested === "boolean" ? requested : await requested;
    try {
      if (stopped && goals) await goals.pauseAfterStop(sessionId, activity);
    } finally {
      await settled?.();
    }
    return stopped;
  } finally {
    admission?.release();
  }
}

export type SessionGoalListener = (sessionId: string, goal: SessionGoal | null) => void;

export type SessionGoalPersistence = SessionSidecarPersistence<SessionGoal | null>;

// Goal text that names no goal — empty, blank, or past the stored bound.
export class SessionGoalTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionGoalTextError";
  }
}

// A status change asked of a session that has no goal to change.
export class SessionGoalMissingError extends Error {
  constructor() {
    super("this session has no goal yet: set one first");
    this.name = "SessionGoalMissingError";
  }
}

function normalizeText(raw: string): string {
  const text = raw.trim();
  if (text.length === 0) {
    throw new SessionGoalTextError("goal text is empty");
  }
  if (text.length > MAX_SESSION_GOAL_CHARS) {
    throw new SessionGoalTextError(
      `goal text is longer than ${MAX_SESSION_GOAL_CHARS} characters`,
    );
  }
  return text;
}

export class SessionGoalStore {
  private readonly sidecar: SessionSidecar<SessionGoal | null>;
  // Only an accepted local or remote Stop can leave this intent. Its lifetime
  // is bounded by the owning conversation surface, not the persisted goal.
  private readonly pendingStops = new WeakMap<GoalActivity, string>();

  constructor(
    private readonly persistence: SessionGoalPersistence,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.sidecar = new SessionSidecar("session-goal", persistence, copyGoal);
  }

  get(sessionId: string): SessionGoal | null {
    return copyGoal(this.sidecar.current(sessionId));
  }

  async pauseAfterStop(sessionId: string, activity: GoalActivity): Promise<void> {
    this.pendingStops.delete(activity);
    try {
      if (this.get(sessionId)?.status === "running") await this.pause(sessionId);
    } catch (error) {
      this.pendingStops.set(activity, sessionId);
      throw error;
    }
  }

  hasPendingStop(sessionId: string, activity: GoalActivity): boolean {
    return this.pendingStops.get(activity) === sessionId;
  }

  // Replacing goal text preserves spent revival budget; upsert starts running and an explicit pause may follow.
  set(sessionId: string, text: string): Promise<SessionGoal> {
    const normalized = normalizeText(text);
    const held = this.sidecar.current(sessionId);
    const timestamp = this.now();
    const next: SessionGoal = held === null
      ? {
          text: normalized,
          status: "running",
          round: 0,
          ceiling: SESSION_GOAL_CEILING,
          createdAt: timestamp,
          updatedAt: timestamp,
        }
      : { ...withoutPause(held), text: normalized, status: "running", updatedAt: timestamp };
    return this.commit(sessionId, next);
  }

  // `resume` on a goal whose budget is already spent would be a resume that revives nothing, so it extends the ceiling by one more allowance — the same
  // answer the user gives the chip when it asks whether to continue.
  resume(sessionId: string): Promise<SessionGoal> {
    const held = this.require(sessionId);
    const ceiling = held.round >= held.ceiling
      ? held.round + SESSION_GOAL_CEILING
      : held.ceiling;
    return this.commit(sessionId, {
      ...withoutPause(held),
      status: "running",
      ceiling,
      updatedAt: this.now(),
    });
  }

  pause(sessionId: string, pausedBecause?: SessionGoalPauseReason): Promise<SessionGoal> {
    return this.commit(sessionId, {
      ...withoutPause(this.require(sessionId)),
      status: "paused",
      ...(pausedBecause === undefined ? {} : { pausedBecause }),
      updatedAt: this.now(),
    });
  }

  complete(sessionId: string): Promise<SessionGoal> {
    return this.commit(sessionId, {
      ...withoutPause(this.require(sessionId)),
      status: "complete",
      updatedAt: this.now(),
    });
  }

  // Spend one revival. Persisted BEFORE the revival turn runs, so a turn that crashes or is interrupted still consumed its round — the alternative is a
  // failing goal that revives forever.
  recordRevival(sessionId: string): Promise<SessionGoal> {
    const held = this.require(sessionId);
    return this.commit(sessionId, {
      ...held,
      round: held.round + 1,
      updatedAt: this.now(),
    });
  }

  // Manual dismiss: drop the goal (memory + sidecar) and emit the absence.
  async clear(sessionId: string): Promise<void> {
    await this.persistence.save(sessionId, null);
    this.sidecar.publish(sessionId, null);
  }

  /** The conversation was deleted: drop the held goal so revival reads the (now absent) goal from disk. */
  forget(sessionId: string): void {
    this.sidecar.forget(sessionId);
  }

  onChange(listener: SessionGoalListener, activity?: GoalActivity): () => void {
    return this.sidecar.onChange((id, goal) => {
      // A newer committed goal choice supersedes a failed Stop before the
      // surface evaluates whether to revive it.
      if (activity && this.hasPendingStop(id, activity)) this.pendingStops.delete(activity);
      listener(id, goal);
    });
  }

  private require(sessionId: string): SessionGoal {
    const held = this.sidecar.current(sessionId);
    if (held === null) throw new SessionGoalMissingError();
    return held;
  }

  private async commit(sessionId: string, next: SessionGoal): Promise<SessionGoal> {
    await this.persistence.save(sessionId, next);
    this.sidecar.publish(sessionId, next);
    return { ...next };
  }
}

function withoutPause({ pausedBecause: _ended, ...goal }: SessionGoal): SessionGoal {
  return goal;
}

function copyGoal(goal: SessionGoal | null): SessionGoal | null {
  return goal === null ? null : { ...goal };
}
