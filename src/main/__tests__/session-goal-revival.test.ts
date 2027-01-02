import { holdUntilSettingsRead, settingsWereRead } from "../../data/settings-read-state.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformConversationEvent } from "../../engine/conversation-platform-protocol.js";
import { createConversationActivityCoordinator } from "../../engine/conversation-activity-coordinator.js";
import { interruptRunningTurnsForExit, isHostExitAbort, registerRunningTurn } from "../../engine/turn/turn-journal.js";
import { createSessionGoalRevival } from "../session-goal-revival.js";
import { stopTurnAndGoal } from "../session-goal-store.js";
import { SESSION_GOAL_CEILING } from "../../shared/session-goal.js";
import { makeSessionGoalStore } from "../../__tests__/test-helpers.js";

const SESSION = "session-a";

function harness(overrides: {
  currentSessionId?: () => string;
  isAttached?: () => boolean;
  hasActiveTurn?: () => boolean;
  refuseNewTurns?: boolean;
} = {}) {
  const { store: goals, disk } = makeSessionGoalStore();
  const activity = createConversationActivityCoordinator();
  const turns: Array<{ input: string; displayText: string }> = [];
  let leaseHeld = false;
  const runTurn = vi.fn(async (turn: { input: string; displayText: string }) => {
    turns.push(turn);
    revival.observe({ kind: "tool.started" } as never);
  });
  const revival = createSessionGoalRevival({
    goals,
    activity,
    currentSessionId: overrides.currentSessionId ?? (() => SESSION),
    isAttached: overrides.isAttached ?? (() => true),
    isBusy: () => leaseHeld,
    hasActiveTurn: overrides.hasActiveTurn ?? (() => false),
    tryTakeTurn: (body) => {
      if (leaseHeld || overrides.refuseNewTurns) return null;
      leaseHeld = true;
      return body(new AbortController().signal).finally(() => {
        leaseHeld = false;
      });
    },
    runTurn,
  });
  // One turn ending, awaited to its settled state.
  const settle = async () => {
    revival.reviveIfDue();
    // The driver's work is a chain of microtasks behind the lease; two ticks is enough for one revival to finish and for its own settle NOT to be implied
    // (production re-enters through the coordinator, not from here).
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  // The goal-change trigger and the settled-turn trigger are the same evaluation; naming both makes the tests say which one they mean.
  return { goals, activity, turns, runTurn, settle, revive: settle, disk, observe: revival.observe };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("session goal revival", () => {
  it("does nothing when the session has no goal", async () => {
    const h = harness();
    await h.settle();
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  it("spends no round while the settings cannot be read", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    holdUntilSettingsRead("/ave/config/settings.json");
    try { await h.settle(); } finally { settingsWereRead(); }
    expect(h.runTurn).not.toHaveBeenCalled();
    expect(h.goals.get(SESSION)?.round).toBe(0);
  });

  it("revives with the round advancing on every settled turn", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    await h.settle();
    await h.settle();
    await h.settle();
    expect(h.turns).toHaveLength(3);
    expect(h.turns.map((t) => t.displayText)).toEqual([
      `목표 계속 진행 1/${SESSION_GOAL_CEILING}`,
      `목표 계속 진행 2/${SESSION_GOAL_CEILING}`,
      `목표 계속 진행 3/${SESSION_GOAL_CEILING}`,
    ]);
    expect(h.turns[0]!.input).toContain("ship it");
    expect(h.goals.get(SESSION)?.round).toBe(3);
  });

  it("stops once the goal is marked complete", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    await h.settle();
    await h.goals.complete(SESSION);
    await h.settle();
    expect(h.turns).toHaveLength(1);
  });

  it("stops while the goal is paused and continues from the same round", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    await h.settle();
    await h.goals.pause(SESSION);
    await h.settle();
    await h.settle();
    expect(h.turns).toHaveLength(1);

    await h.goals.resume(SESSION);
    await h.settle();
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]!.displayText).toBe(`목표 계속 진행 2/${SESSION_GOAL_CEILING}`);
  });

  it("starts on a resume, without waiting for a turn to end first", async () => {
    // A resume while the session sits idle has no turn to follow. If the only trigger were a settled turn, the button would move the chip and change nothing
    // until the user typed again — a no-op with a label.
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    await h.settle();
    await h.goals.pause(SESSION);
    expect(h.turns).toHaveLength(1);

    await h.goals.resume(SESSION);
    await h.revive();
    expect(h.turns).toHaveLength(2);
  });

  it("stops at the ceiling instead of silently continuing", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    for (let i = 0; i < SESSION_GOAL_CEILING + 5; i += 1) await h.settle();
    expect(h.turns).toHaveLength(SESSION_GOAL_CEILING);
    expect(h.goals.get(SESSION)?.round).toBe(SESSION_GOAL_CEILING);
  });

  it("continues past the ceiling only when the user resumes it", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    for (let i = 0; i < SESSION_GOAL_CEILING + 2; i += 1) await h.settle();
    expect(h.turns).toHaveLength(SESSION_GOAL_CEILING);

    await h.goals.resume(SESSION);
    await h.settle();
    expect(h.turns).toHaveLength(SESSION_GOAL_CEILING + 1);
  });

  it("does not revive a session the group is no longer holding", async () => {
    let holding = SESSION;
    const h = harness({ currentSessionId: () => holding });
    await h.goals.set(SESSION, "ship it");
    holding = "another-session";
    await h.settle();
    expect(h.runTurn).not.toHaveBeenCalled();
    expect(h.goals.get(SESSION)?.round).toBe(0);
  });

  it("does not revive once the tile is released or the window is gone", async () => {
    let attached = true;
    const h = harness({ isAttached: () => attached });
    await h.goals.set(SESSION, "ship it");
    attached = false;
    await h.settle();
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  it("does not stack a revival on a turn that is already running", async () => {
    const h = harness({ hasActiveTurn: () => true });
    await h.goals.set(SESSION, "ship it");
    await h.settle();
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  const WORKS: readonly PlatformConversationEvent["kind"][] = ["turn.started", "tool.started"];
  const play = (h: ReturnType<typeof harness>, kinds: readonly PlatformConversationEvent["kind"][], category?: string) => {
    for (const kind of kinds) h.observe({ kind, ...(category ? { failure: { category, summary: "x" } } : {}) } as never);
  };

  it.each([false, true])("defers a locked goal without losing its pending pause (failed turn: %s)", async failed => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    if (failed) play(h, ["turn.started", "turn.error"], "network");
    vi.spyOn(h.goals, "get").mockImplementationOnce(() => { throw new Error("metadata locked"); });
    await h.settle();
    expect(h.turns).toHaveLength(0);
    expect(h.disk.get(SESSION)?.round).toBe(0);
    await h.settle();
    expect(h.turns).toHaveLength(failed ? 0 : 1);
    expect(h.goals.get(SESSION)).toMatchObject(failed
      ? { status: "paused", pausedBecause: "error", round: 0 }
      : { status: "running", round: 1 });
  });

  it("keeps a running goal on disk when host exit interrupts a turn", async () => {
    const h = harness({ refuseNewTurns: true });
    await h.goals.set(SESSION, "ship it");
    play(h, ["turn.started"]);
    let hostExit = false;
    const turn = registerRunningTurn(reason => {
      hostExit = isHostExitAbort(reason);
      h.observe({ kind: "turn.completed", interrupted: true });
      turn.settle();
    });
    await expect(interruptRunningTurnsForExit(1_000)).resolves.toEqual({ turns: 1, settled: true });
    expect(hostExit).toBe(true);
    await h.settle();
    expect(h.disk.get(SESSION)).toMatchObject({ status: "running", round: 0 });
    expect(h.runTurn).not.toHaveBeenCalled();
  });

  it("does not treat a rejected remote stop or an unrelated interruption as a user pause", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    play(h, ["turn.started"]);
    await expect(stopTurnAndGoal(h.goals, SESSION, h.activity, () => false)).resolves.toBe(false);
    h.observe({ kind: "turn.completed", interrupted: true });
    await h.settle();
    expect(h.disk.get(SESSION)).toMatchObject({ status: "running", round: 1 });
    expect(h.turns).toHaveLength(1);
  });

  it("retries only the requesting surface's accepted Stop after a read and write failure", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    play(h, ["turn.started"]);
    vi.spyOn(h.goals, "get").mockImplementationOnce(() => { throw new Error("metadata locked"); });
    await expect(stopTurnAndGoal(h.goals, SESSION, h.activity, () => true)).rejects.toThrow("metadata locked");
    expect(h.goals.hasPendingStop(SESSION, createConversationActivityCoordinator())).toBe(false);
    expect(h.goals.hasPendingStop("other", h.activity)).toBe(false);
    vi.spyOn(h.goals, "pause").mockRejectedValueOnce(new Error("write still locked"));
    await h.settle();
    await h.settle();
    await h.settle();
    expect(h.turns).toHaveLength(0);
    expect(h.goals.get(SESSION)).toMatchObject({ status: "paused", round: 0 });
    await h.goals.resume(SESSION);
    await h.revive();
    expect(h.turns).toHaveLength(1);
  });

  it("lets a new committed goal supersede a failed Stop before idle", async () => {
    const h = harness();
    await h.goals.set(SESSION, "first goal");
    vi.spyOn(h.goals, "pause").mockRejectedValueOnce(new Error("write locked"));
    await expect(stopTurnAndGoal(h.goals, SESSION, h.activity, () => true)).rejects.toThrow("write locked");
    const unsubscribe = h.goals.onChange(() => {}, h.activity);
    await h.goals.set(SESSION, "replacement goal");
    unsubscribe();
    await h.settle();
    expect(h.turns[0]?.input).toContain("replacement goal");
  });

  it.each([
    ["an error", "provider", "error"], ["a rejected key", "auth", "error"], ["a usage limit", "rate-limit", "usage-limit"],
  ])("pauses after a continued turn that ends in %s, and keeps its rounds", async (_name, category, pausedBecause) => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    h.runTurn.mockImplementation(async () => { play(h, [...WORKS, "turn.error"], category); });
    await h.settle();
    await h.settle();
    await h.settle();
    expect(h.runTurn).toHaveBeenCalledTimes(1);
    expect(h.goals.get(SESSION)).toMatchObject({ status: "paused", pausedBecause, round: 1 });
  });

  it("pauses after the person's own message ends in an error, without another round", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    play(h, ["turn.started", "turn.error"], "network");
    await h.settle();
    expect(h.runTurn).not.toHaveBeenCalled();
    expect(h.goals.get(SESSION)).toMatchObject({ status: "paused", pausedBecause: "error", round: 0 });
  });

  it("pauses when the continued turn throws", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    h.runTurn.mockRejectedValueOnce(new Error("provider down"));
    await h.settle();
    await h.settle();
    expect(h.runTurn).toHaveBeenCalledTimes(1);
    expect(h.goals.get(SESSION)).toMatchObject({ status: "paused", pausedBecause: "error", round: 1 });
  });

  it("pauses after two continued turns in a row without a tool call, and goes on when asked", async () => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    h.runTurn.mockImplementation(async () => { play(h, ["turn.started", "assistant.text.delta"]); });
    for (let round = 0; round < 4; round += 1) await h.settle();
    expect(h.runTurn).toHaveBeenCalledTimes(2);
    expect(h.goals.get(SESSION)).toMatchObject({ status: "paused", pausedBecause: "no-progress", round: 2 });
    const resumed = await h.goals.resume(SESSION);
    expect(resumed).toMatchObject({ status: "running", round: 2 });
    expect(resumed).not.toHaveProperty("pausedBecause");
    await h.settle();
    await h.settle();
    expect(h.runTurn).toHaveBeenCalledTimes(4);
  });

  it.each([["a tool call", WORKS, true], ["the person's message", ["turn.started"], false]] as const)("counts the rounds without a tool call anew after %s", async (_name, kinds, continued) => {
    const h = harness();
    await h.goals.set(SESSION, "ship it");
    const silent = async () => { play(h, ["turn.started"]); };
    h.runTurn.mockImplementation(silent);
    await h.settle();
    if (continued) h.runTurn.mockImplementationOnce(async () => { play(h, kinds); });
    else play(h, kinds);
    await h.settle();
    await h.settle();
    expect(h.goals.get(SESSION)?.status).toBe("running");
  });
});
