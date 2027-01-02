import { describe, expect, it } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { ConversationInputBinding } from "../../ipc/handlers/conversation-input.js";
import { createConversationActivityCoordinator } from "../conversation-activity-coordinator.js";

describe("ConversationActivityCoordinator", () => {
  it("treats a session transition as busy before deferred surface work can enter", async () => {
    const coordinator = createConversationActivityCoordinator();
    let transitioning = true;
    coordinator.bindSessionTransitionGuard(() => transitioning, () => () => undefined);
    let turnEntered = false;
    let mutationEntered = false;

    expect(coordinator.isBusy()).toBe(true);
    expect(coordinator.tryTrackTurn(async () => { turnEntered = true; })).toBeNull();
    expect(coordinator.trackMutation(async () => { mutationEntered = true; })).toBeNull();
    await expect(coordinator.trackTurn(async () => { turnEntered = true; })).rejects.toThrow("streaming-active");
    expect(turnEntered).toBe(false);
    expect(mutationEntered).toBe(false);

    transitioning = false;
    await expect(coordinator.trackTurn(async () => "entered")).resolves.toBe("entered");
  });

  it("seals admission atomically while exposing the owner that must drain", async () => {
    const coordinator = createConversationActivityCoordinator();
    let finishOwner!: () => void;
    const owner = coordinator.trackMutation(
      () => new Promise<void>((resolve) => { finishOwner = resolve; }),
    );
    expect(owner).not.toBeNull();

    const admission = coordinator.beginSessionTransitionAdmission();
    expect(admission?.owner).toBe(owner);
    expect(coordinator.isBusy()).toBe(true);
    expect(coordinator.tryTrackTurn(async () => undefined)).toBeNull();
    expect(coordinator.trackMutation(async () => undefined)).toBeNull();
    expect(coordinator.beginSessionTransitionAdmission()).toBeNull();

    await Promise.resolve();
    finishOwner();
    await admission?.owner;
    expect(coordinator.isBusy()).toBe(true);
    admission?.release();
    expect(coordinator.isBusy()).toBe(false);
  });

  it("uses one turn lease across all callers and releases it after completion", async () => {
    const coordinator = createConversationActivityCoordinator();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = coordinator.trackTurn(async () => {
      await waiting;
      return "first";
    });

    await expect(coordinator.trackTurn(async () => "second")).rejects.toThrow("streaming-active");
    expect(coordinator.trackMutation(async () => "mutate")).toBeNull();

    release();
    await expect(first).resolves.toBe("first");
    await expect(coordinator.trackTurn(async () => "third")).resolves.toBe("third");
  });

  it("publishes a mutation lease before deferred work can re-enter", async () => {
    const coordinator = createConversationActivityCoordinator();
    let reentrant: Promise<unknown> | undefined;

    const mutation = coordinator.trackMutation(async () => {
      reentrant = coordinator.trackTurn(async () => "turn");
      return "mutation";
    });

    expect(mutation).not.toBeNull();
    await expect(mutation).resolves.toBe("mutation");
    await expect(reentrant).rejects.toThrow("streaming-active");
  });

  it("allocates stable process-wide stream ids", () => {
    const coordinator = createConversationActivityCoordinator();
    expect(coordinator.allocateStreamId()).toBe(1);
    expect(coordinator.allocateStreamId()).toBe(2);
  });

  it.each([["answered", "end_turn", ["second"]], ["cut short", "interrupted", []], ["refused", undefined, []]] as const)(
    "sends what waited after a Stop once the next message from the phone page is %s", async (_name, stopReason, sent) => {
      const activity = createConversationActivityCoordinator();
      const deliveries: string[] = [];
      const binding = new ConversationInputBinding(() => 1, {
        getSessionId: () => "session", isCurrent: () => true, isReady: () => true, isHeld: () => false,
        isBusy: activity.isBusy, isTurnRunning: () => activity.activeTurn() !== null, publish: () => {},
        send: (claim, admission) => { admission.enter(); deliveries.push(...claim.rows.map(row => row.text)); return true; },
      });
      binding.observe(activity.onTurnOutcome(result => binding.observeOutcome(result)), activity.onAdmissionOpen(binding.reconcile));
      const stopped = deferred<void>();
      const running = activity.trackTurn(async () => { await stopped.promise; return { stopReason: "interrupted" }; });
      binding.command({ kind: "add", generation: binding.current().generation, mode: "queue", text: "second" }, false);
      binding.pauseForStop();
      stopped.resolve();
      await running;
      expect(deliveries).toEqual([]);

      const answer = deferred<void>();
      const next = activity.trackTurn(async () => { await answer.promise; return stopReason === undefined ? { ok: false, error: "no-provider" } : { ok: true, stopReason }; });
      binding.releaseAfterAnswer();
      binding.reconcile();
      expect([deliveries, binding.waiting()]).toEqual([[], { count: 1, held: true }]);
      answer.resolve();
      await next;
      expect(deliveries).toEqual(sent);
      binding.retire();
    });

  it("waits for the stopped lease to settle before resuming its steers", async () => {
    const activity = createConversationActivityCoordinator();
    const release = deferred<void>();
    const deliveries: string[] = [];
    const binding = new ConversationInputBinding(() => 1, {
      getSessionId: () => "session",
      isCurrent: () => true, isReady: () => true, isHeld: () => false,
      isBusy: activity.isBusy, isTurnRunning: () => activity.activeTurn() !== null,
      publish: () => {},
      steer: queue => { queue.tryClaim(claim => queue.handOff(claim.requestId, claim.requestId), { turnId: "stopping-turn" }); },
      send: (claim, admission) => {
        admission.enter();
        deliveries.push(...claim.rows.map(row => row.text));
        return true;
      },
    });
    binding.observe(activity.onTurnOutcome(result => binding.observeOutcome(result)), activity.onAdmissionOpen(binding.reconcile));
    const running = activity.trackTurn(async () => {
      await release.promise;
      return { stopReason: "interrupted" };
    });
    const generation = binding.current().generation;
    binding.command({ kind: "add", generation, mode: "steer", text: "first" }, false);
    binding.command({ kind: "add", generation, mode: "steer", text: "second" }, false);
    binding.pauseForStop();
    activity.abortActiveTurn();
    binding.command({ kind: "resume", generation }, false);
    expect(deliveries).toEqual([]);
    expect(binding.current().snapshot().rows.map(row => row.delivery.state)).toEqual(["handed-off", "pending"]);
    release.resolve();
    await running;
    expect(deliveries).toEqual(["first", "second"]);
    expect(binding.current().snapshot().rows).toEqual([]);
  });
});

describe("ConversationActivityCoordinator tryTrackTurn", () => {
  it("fails before a state-changing factory can run", async () => {
    const coordinator = createConversationActivityCoordinator();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = coordinator.trackTurn(async () => {
      await waiting;
    });
    let changedState = false;

    expect(coordinator.tryTrackTurn(async () => {
      changedState = true;
    })).toBeNull();
    expect(changedState).toBe(false);

    release();
    await first;
  });
});

describe("ConversationActivityCoordinator onTurnSettled", () => {
  it("notifies after the lease is released, so a listener can start the next turn", async () => {
    const coordinator = createConversationActivityCoordinator();
    const busyWhenNotified: boolean[] = [];
    coordinator.onTurnSettled(() => busyWhenNotified.push(coordinator.isBusy()));

    await coordinator.trackTurn(async () => {});
    await coordinator.trackTurn(async () => {});
    expect(busyWhenNotified).toEqual([false, false]);
  });

  it("notifies for a turn that threw, and stops once unsubscribed", async () => {
    const coordinator = createConversationActivityCoordinator();
    let notified = 0;
    const unsubscribe = coordinator.onTurnSettled(() => { notified += 1; });

    await expect(coordinator.trackTurn(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(notified).toBe(1);

    unsubscribe();
    await coordinator.trackTurn(async () => {});
    expect(notified).toBe(1);
  });

  it("does not notify for a mutation lease — only turns end turns", async () => {
    const coordinator = createConversationActivityCoordinator();
    let notified = 0;
    coordinator.onTurnSettled(() => { notified += 1; });
    await coordinator.trackMutation(async () => {});
    expect(notified).toBe(0);
  });

  describe("onIdle (design §18.7.4)", () => {
    it("fires when a session mutation with no turn completes", async () => {
      const coordinator = createConversationActivityCoordinator();
      const fired: boolean[] = [];
      coordinator.onIdle(() => fired.push(coordinator.isBusy()));
      let finish!: () => void;
      const mutation = coordinator.trackMutation(() => new Promise<void>((resolve) => { finish = resolve; }));
      expect(coordinator.isBusy()).toBe(true);
      await Promise.resolve();
      expect(fired).toEqual([]);
      finish();
      await mutation;
      expect(fired).toEqual([false]);
    });

    it("fires when a transition admission is released, and when a turn settles", async () => {
      const coordinator = createConversationActivityCoordinator();
      let count = 0;
      coordinator.onIdle(() => { count += 1; });
      const admission = coordinator.beginSessionTransitionAdmission();
      admission?.release();
      expect(count).toBe(1);
      await coordinator.trackTurn(async () => undefined);
      expect(count).toBe(2);
    });

    it("does not run idle work when a turn-settled listener acquires the next turn", async () => {
      const coordinator = createConversationActivityCoordinator();
      let nextTurn: Promise<void> | null = null;
      let finishNext: (() => void) | undefined;
      let idleCount = 0;
      coordinator.onIdle(() => { idleCount += 1; });
      const stopSettled = coordinator.onTurnSettled(() => {
        stopSettled();
        nextTurn = coordinator.trackTurn(() => new Promise<void>((resolve) => {
          finishNext = resolve;
        }));
      });

      await coordinator.trackTurn(async () => undefined);
      expect(nextTurn).not.toBeNull();
      expect(idleCount).toBe(0);
      if (!finishNext || !nextTurn) throw new Error("turn-settled listener did not acquire the next turn");

      finishNext();
      await nextTurn;
      expect(idleCount).toBe(1);
    });

    it("defers turn-settled work until an overlapping transition admission releases", async () => {
      const coordinator = createConversationActivityCoordinator();
      let finishTurn: (() => void) | undefined;
      let nextTurn: Promise<void> | null = null;
      let busyWhenSettled: boolean | undefined;
      const stopSettled = coordinator.onTurnSettled(() => {
        stopSettled();
        busyWhenSettled = coordinator.isBusy();
        nextTurn = coordinator.trackTurn(async () => undefined);
      });
      const turn = coordinator.trackTurn(() => new Promise<void>((resolve) => {
        finishTurn = resolve;
      }));
      await Promise.resolve();
      const admission = coordinator.beginSessionTransitionAdmission();
      if (!finishTurn || !admission) throw new Error("turn or transition admission did not start");

      finishTurn();
      await turn;
      expect(coordinator.isBusy()).toBe(true);
      expect(busyWhenSettled).toBeUndefined();

      admission.release();
      expect(busyWhenSettled).toBe(false);
      if (!nextTurn) throw new Error("turn-settled listener did not acquire the next turn");
      await nextTurn;
    });

    it("fires when a bound loop's session transition ends, and not while something else keeps it busy", async () => {
      const coordinator = createConversationActivityCoordinator();
      let transitioning = true;
      let settled: (() => void) | null = null;
      coordinator.bindSessionTransitionGuard(() => transitioning, (notify) => {
        settled = notify;
        return () => { settled = null; };
      });
      let count = 0;
      coordinator.onIdle(() => { count += 1; });
      settled!();
      expect(count).toBe(0);
      transitioning = false;
      settled!();
      expect(count).toBe(1);
    });

    it("stops after unsubscribe", async () => {
      const coordinator = createConversationActivityCoordinator();
      let count = 0;
      const off = coordinator.onIdle(() => { count += 1; });
      off();
      await coordinator.trackTurn(async () => undefined);
      expect(count).toBe(0);
    });
  });
});


describe("admitted turn cancellation", () => {
  it("latches cancellation before deferred preparation and gives the next lease a fresh signal", async () => {
    const coordinator = createConversationActivityCoordinator();
    const signals: AbortSignal[] = [];
    const first = coordinator.trackTurn(async (signal) => { signals.push(signal); });
    coordinator.abortActiveTurn();
    await first;
    expect(signals[0]?.aborted).toBe(true);
    const second = coordinator.trackTurn(async (signal) => { signals.push(signal); });
    await second;
    coordinator.abortActiveTurn();
    expect(signals[1]?.aborted).toBe(false);
    expect(signals[0]).not.toBe(signals[1]);
  });
});
