import { TEST_OWNER } from "./routines-fixture.js";
import { withRoutinesStore } from "./support/routines-store.js";
import { describe, it, expect, vi } from "vitest";
import * as homeTrust from "../../shared/ave-home-trust.js";
import { observeStorageNotices } from "../storage/feature-namespace.js";
import { readFileSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { deferred } from "../../__tests__/support/deferred.js";
import { withInProcessFileQueue } from "../../lib/with-file-lock.js";
import { RoutinesScheduler } from "../routines-scheduler.js";
import { MAX_LLM_SESSION_ROUTINES, RoutinesStore } from "../routines-store.js";
import { listRoutineOccurrences } from "../../routines/occurrences.js";
import { futureIso, tempRoutinesStore, pastIso } from "./routines-fixture.js";

describe("RoutinesScheduler — llm-session dispatch", () => {
  it.each([
    { name: "keeps a missed one-shot spent after a backward clock change following Resume", observation: "resume" },
    { name: "keeps a missed one-shot spent after admission and a due-time scheduler scan", observation: "scan" },
    { name: "documents the rollback limit: a paused one-shot dispatches without a due-time scan or Resume", observation: "none" },
  ])(
    "$name",
    ({ observation }) => withRoutinesStore(async ({ store, dir }) => {
      const start = Date.now();
      const slot = start + 60_000;
      const at = new Date(slot).toISOString();
      const input = { ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Briefing" } as const;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(start);
        const oneShot = await store.add({ ...input, schedule: { at } });
        await store.pause(oneShot.id, "user");
        const dailyAt = new Date(slot + 60_000).toISOString();
        const addDaily = () => store.add({ ...input, schedule: { at: dailyAt, repeat: { kind: "daily" } } });
        for (let i = 1; i < MAX_LLM_SESSION_ROUTINES; i++) await addDaily();

        vi.setSystemTime(slot);
        if (observation === "resume") await store.resume(oneShot.id);
        await addDaily();
        if (observation === "scan") {
          const scheduler = new RoutinesScheduler(store, async () => []);
          const onFire = vi.fn();
          scheduler.onLlmSession(onFire);
          scheduler.start();
          await scheduler.stop();
          expect(onFire).not.toHaveBeenCalled();
          const missed = store.list().find(({ id }) => id === oneShot.id);
          expect(missed).toMatchObject({ pausedAt: new Date(start).toISOString(), missedAt: at });
          expect(missed?.lastFiredAt).toBeUndefined();
          expect(missed?.resumedAt).toBeUndefined();
          expect(missed?.runs).toBeUndefined();
        }
        const reloaded = new RoutinesStore(join(dir, "routines.json"));
        await reloaded.load();
        vi.setSystemTime(start);
        await reloaded.pause(oneShot.id, "user");
        const resumed = await reloaded.resume(oneShot.id);
        const occurrences = listRoutineOccurrences(reloaded.list(), { from: start, to: slot + 1, now: Date.now() });
        vi.setSystemTime(slot + 60_000);

        const scheduler = new RoutinesScheduler(reloaded, async () => []);
        const fired: string[] = [];
        scheduler.onLlmSession(({ routine }) => fired.push(routine.id));
        await scheduler.checkAndFire();
        const missedOccurrence = { routineId: oneShot.id, at, status: "missed" };
        if (observation === "none") {
          expect(fired).toContain(oneShot.id);
          expect(fired).toHaveLength(MAX_LLM_SESSION_ROUTINES + 1);
          expect(occurrences).not.toContainEqual(missedOccurrence);
          expect(resumed?.missedAt).toBeUndefined();
        } else {
          expect(fired).not.toContain(oneShot.id);
          expect(fired).toHaveLength(MAX_LLM_SESSION_ROUTINES);
          expect(occurrences).toContainEqual(missedOccurrence);
          expect(resumed?.missedAt).toBe(at);
        }
        expect(resumed?.oneShotSlotConsumed).toBeUndefined();
        expect(resumed?.resumedAt).toBe(new Date(start).toISOString());
      } finally {
        vi.useRealTimers();
      }
    })(),
  );

  it("scans paused one-shots at startup and on wake", withRoutinesStore(async ({ store }) => {
    const input = { ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Reminder" } as const;
    const start = Date.now();
    const startup = await store.add({ ...input, schedule: { at: new Date(start - 60_000).toISOString() } });
    const wake = await store.add({ ...input, schedule: { at: new Date(start + 60_000).toISOString() } });
    await store.pause(startup.id, "user");
    await store.pause(wake.id, "user");
    const powerMonitor = new EventEmitter();
    const scheduler = new RoutinesScheduler(store, async () => [], powerMonitor);
    const onFire = vi.fn();
    scheduler.onNotification(onFire);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      scheduler.start();
      await vi.waitFor(() => expect(store.list().find(({ id }) => id === startup.id)?.missedAt).toBe(new Date(start).toISOString()));
      expect(store.list().find(({ id }) => id === wake.id)?.missedAt).toBeUndefined();
      vi.setSystemTime(start + 60_000);
      powerMonitor.emit("resume");
      await vi.waitFor(() => expect(store.list().find(({ id }) => id === wake.id)?.missedAt).toBe(wake.schedule?.at));
      expect(onFire).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
      vi.useRealTimers();
    }
    expect(powerMonitor.listenerCount("resume")).toBe(0);
  }));

  it.each(["wake", "tick"])("records a miss on %s while dispatch is busy", (event) => withRoutinesStore(async ({ store, dir }) => {
    const start = Date.now();
    const slot = start + 30_000;
    const at = new Date(slot).toISOString();
    const dailySlot = slot + 60_000;
    const input = { ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Briefing" } as const;
    const pluginCheckStarted = deferred<void>();
    const releasePluginCheck = deferred<void>();
    const dispatched = deferred<string>();
    const powerMonitor = new EventEmitter();
    const scheduler = new RoutinesScheduler(store, async () => {
      pluginCheckStarted.resolve();
      await releasePluginCheck.promise;
      return ["calendar"];
    }, powerMonitor);
    scheduler.onLlmSession(({ routine }) => dispatched.resolve(routine.id));

    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let dispatchStarted = false;
    try {
      vi.setSystemTime(start);
      const oneShot = await store.add({ ...input, schedule: { at } });
      await store.pause(oneShot.id, "user");
      const busy = await store.add({ ...input,
        schedule: { at: new Date(start).toISOString(), repeat: { kind: "interval", intervalMs: 60_000 } },
        scope: { pluginIds: { mode: "allow", ids: ["calendar"] }, directories: [], forcedPluginIds: [] },
      });
      const addDaily = () => store.add({ ...input, schedule: { at: new Date(dailySlot).toISOString(), repeat: { kind: "daily" } } });
      for (let i = 2; i < MAX_LLM_SESSION_ROUTINES; i++) await addDaily();

      scheduler.start();
      await pluginCheckStarted.promise;
      dispatchStarted = true;
      if (event === "wake") {
        vi.setSystemTime(slot);
        powerMonitor.emit("resume");
        vi.setSystemTime(slot + 1);
        powerMonitor.emit("resume");
      } else {
        vi.advanceTimersByTime(30_000);
      }
      await addDaily();
      vi.setSystemTime(start);
      const resumed = await store.resume(oneShot.id);
      await scheduler.stop();
      releasePluginCheck.resolve();
      expect(await dispatched.promise).toBe(busy.id);

      const reloaded = new RoutinesStore(join(dir, "routines.json"));
      await reloaded.load();
      const occurrences = listRoutineOccurrences(reloaded.list(), { from: start, to: slot + 1, now: start });
      vi.setSystemTime(dailySlot);
      const nextScan = new RoutinesScheduler(reloaded, async () => ["calendar"]);
      const fired: string[] = [];
      nextScan.onLlmSession(({ routine }) => fired.push(routine.id));
      await nextScan.checkAndFire();

      expect({ missedAt: resumed?.missedAt, originalFired: fired.includes(oneShot.id), dispatches: fired.length })
        .toEqual({ missedAt: at, originalFired: false, dispatches: MAX_LLM_SESSION_ROUTINES });
      expect(occurrences).toContainEqual({ routineId: oneShot.id, at, status: "missed" });
    } finally {
      releasePluginCheck.resolve();
      await scheduler.stop();
      if (dispatchStarted) await dispatched.promise;
      vi.useRealTimers();
    }
  })());

  it("fires onLlmSession handler when llm-session routine is due", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "llm-session",
      schedule: { at: pastIso() },
      prePrompt: "test prompt",
      title: "test",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });

    await scheduler.checkAndFire();
    expect(fired).toHaveLength(1);
  }));

  it("does not fire onNotification for llm-session routine", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "llm-session",
      schedule: { at: pastIso() },
      prePrompt: "test prompt",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    const notifFired: string[] = [];
    scheduler.onNotification(({ routine }) => { notifFired.push(routine.id); });

    await scheduler.checkAndFire();
    expect(notifFired).toHaveLength(0);
  }));
});

describe("RoutinesScheduler — storage recovery", () => {
  for (const startup of [true, false]) {
    it(`retries a locked ${startup ? "startup" : "poll"} on the next tick without authorizing stale records`, withRoutinesStore(async ({ store, dir }) => {
      const due = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
        prePrompt: "Briefing", changesProjectFiles: true, schedule: { at: pastIso() },
      });
      const path = join(dir, "routines.json");
      const original = readFileSync(path);
      const current = startup ? new RoutinesStore(path) : store;
      const scheduler = new RoutinesScheduler(current, async () => []);
      const fired = vi.fn();
      scheduler.onLlmSession(fired);
      const notified = vi.fn();
      const stop = observeStorageNotices(notified);
      const locked = vi.spyOn(homeTrust, "readAveHomeInputSync").mockReturnValue({
        status: "untrusted", reason: "unreadable", bytes: Buffer.alloc(0),
      });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        if (startup) await expect(current.load()).rejects.toThrow();
        const scan = vi.spyOn(scheduler, "checkAndFire");
        scheduler.start();
        await Promise.allSettled([scan.mock.results[0].value]);
        await withInProcessFileQueue(path, async () => {});
        expect(current.listForDisplay().routines.map(r => r.id)).toEqual(startup ? [] : [due.id]);
        expect(current.changesProjectFiles(due.id, TEST_OWNER.projectRoot)).toBe(false);
        expect(current.listActive()).toEqual([]);
        expect(current.list()).toEqual([]);
        expect(fired).not.toHaveBeenCalled();
        expect(notified.mock.calls).toEqual([["routines", undefined]]);
        expect(readFileSync(path)).toEqual(original);

        locked.mockRestore();
        vi.advanceTimersByTime(30_000);
        await vi.waitFor(() => expect(fired).toHaveBeenCalledTimes(1));
        expect(fired.mock.calls[0][0].routine.id).toBe(due.id);
        expect(current.changesProjectFiles(due.id, TEST_OWNER.projectRoot)).toBe(true);
        await scheduler.checkAndFire();
        expect(fired).toHaveBeenCalledTimes(1);
      } finally {
        locked.mockRestore();
        stop();
        await scheduler.stop();
        vi.useRealTimers();
      }
    }));
  }

  it("reads repaired records before dispatch and never restores a revoked grant", withRoutinesStore(async ({ store, dir }) => {
    const due = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      prePrompt: "Briefing", changesProjectFiles: true, schedule: { at: pastIso() },
    });
    const path = join(dir, "routines.json");
    const repaired = JSON.parse(readFileSync(path, "utf8"));
    delete repaired.routines[0].changesProjectFiles;
    repaired.routines[0].pausedAt = new Date().toISOString();
    repaired.routines[0].pausedBy = "user";
    writeFileSync(path, "{");
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired = vi.fn();
    scheduler.onLlmSession(fired);
    await expect(store.recordPausedOneShotMisses(new Date(), () => {})).rejects.toThrow();
    expect(store.changesProjectFiles(due.id, TEST_OWNER.projectRoot)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("{");
    writeFileSync(path, JSON.stringify(repaired));
    await scheduler.checkAndFire();
    expect(store.list()[0].pausedBy).toBe("user");
    expect(store.changesProjectFiles(due.id, TEST_OWNER.projectRoot)).toBe(false);
    expect(fired).not.toHaveBeenCalled();
  }));
});

describe("RoutinesScheduler — independent miss observation", () => {
  it("queues a due dispatch while an observation waits for the file queue", withRoutinesStore(async ({ store, dir }) => {
    const due = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
      prePrompt: "Briefing", schedule: { at: pastIso() },
      scope: { pluginIds: { mode: "allow", ids: ["calendar"] }, directories: [], forcedPluginIds: [] },
    });
    const release = deferred<void>();
    const held = withInProcessFileQueue(join(dir, "routines.json"), () => release.promise);
    const markFired = vi.spyOn(store, "markFired");
    const dispatched = vi.fn();
    const scheduler = new RoutinesScheduler(store, async () => ["calendar"]);
    scheduler.onLlmSession(dispatched);
    try {
      scheduler.start();
      await vi.waitFor(() => expect(markFired).toHaveBeenCalledExactlyOnceWith(due.id, [], { scheduled: true }));
      expect(dispatched).not.toHaveBeenCalled();
      release.resolve();
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(1));
    } finally {
      release.resolve();
      await held;
      await scheduler.stop();
      await withInProcessFileQueue(join(dir, "routines.json"), async () => {});
    }
  }));

  it("coalesces ticks and wakes into one pending observation and one follow-up", withRoutinesStore(async ({ store, dir }) => {
    const start = Date.parse("2026-12-08T12:00:00Z");
    const at = "2026-12-08T12:01:00.000Z";
    const powerMonitor = new EventEmitter();
    const scheduler = new RoutinesScheduler(store, async () => [], powerMonitor);
    const observe = vi.spyOn(store, "recordPausedOneShotMisses");
    const release = deferred<void>();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let held: Promise<void> | undefined;
    try {
      vi.setSystemTime(start);
      const routine = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only",
        notificationTitle: "Reminder", schedule: { at },
      });
      await store.pause(routine.id, "user");
      held = withInProcessFileQueue(join(dir, "routines.json"), () => release.promise);
      scheduler.start();
      vi.advanceTimersByTime(30_000);
      powerMonitor.emit("resume");
      vi.advanceTimersByTime(30_000);
      powerMonitor.emit("resume");
      vi.setSystemTime(start);
      powerMonitor.emit("resume");
      expect(observe).toHaveBeenCalledTimes(1);
      release.resolve();
      await vi.waitFor(() => expect(store.list().find(({ id }) => id === routine.id)?.missedAt).toBe(at));
      expect(observe.mock.calls.map(([observedAt]) => observedAt.toISOString())).toEqual([
        new Date(start).toISOString(),
        at,
      ]);
    } finally {
      release.resolve();
      await held;
      await scheduler.stop();
      vi.useRealTimers();
    }
  }));

  it("drains the queued observation on stop and drops its follow-up", withRoutinesStore(async ({ store, dir }) => {
    const powerMonitor = new EventEmitter();
    const scheduler = new RoutinesScheduler(store, async () => [], powerMonitor);
    const observe = vi.spyOn(store, "recordPausedOneShotMisses");
    const release = deferred<void>();
    const held = withInProcessFileQueue(join(dir, "routines.json"), () => release.promise);
    const stopped = vi.fn();
    try {
      scheduler.start();
      powerMonitor.emit("resume");
      const stopping = scheduler.stop().then(stopped);
      await nextTurn();
      expect(stopped).not.toHaveBeenCalled();
      expect(powerMonitor.listenerCount("resume")).toBe(0);
      release.resolve();
      await stopping;
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await held;
      await scheduler.stop();
    }
  }));
});

describe("RoutinesScheduler — notification-only dispatch", () => {
  it("dispatches the 12:01 cron minute once after first-chat provisioning releases the file queue", withRoutinesStore(async ({ store, dir }) => {
    const start = Date.parse("2026-12-08T11:59:45Z");
    const minute = "2026-12-08T12:01Z";
    const entered = deferred<void>();
    const release = deferred<void>();
    const scheduler = new RoutinesScheduler(store, async () => []);
    const onFire = vi.fn();
    scheduler.onNotification(onFire);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let provisioning: Promise<string> | undefined;
    try {
      vi.setSystemTime(start);
      const reminder = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only",
        notificationTitle: "Reminder", schedule: { repeat: { kind: "cron", expression: "1 12 * * *" } },
      });
      const firstChat = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
        prePrompt: "Briefing", schedule: { at: "2026-12-08T13:00:00.000Z" },
      });
      await store.markFired(firstChat.id);
      scheduler.start();
      await withInProcessFileQueue(join(dir, "routines.json"), async () => {});
      await nextTurn();
      provisioning = store.createScheduleChat(firstChat.id, async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      for (let tick = 0; tick < 4; tick++) {
        vi.advanceTimersByTime(30_000);
        await nextTurn();
      }
      expect(onFire).not.toHaveBeenCalled();
      vi.advanceTimersByTime(15_000);
      release.resolve();
      await provisioning;
      await vi.waitFor(() => expect(onFire).toHaveBeenCalledTimes(1));
      vi.advanceTimersByTime(15_000);
      await withInProcessFileQueue(join(dir, "routines.json"), async () => {});
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(store.list().find(({ id }) => id === reminder.id)?.lastFiredMinuteUTC).toBe(minute);
    } finally {
      release.resolve();
      await provisioning;
      await scheduler.stop();
      vi.useRealTimers();
    }
  }));

  it("records a miss when Pause queues before the deadline scan", withRoutinesStore(async ({ store, dir }) => {
    const start = Date.now();
    const slot = start + 60_000;
    const at = new Date(slot).toISOString();
    const releaseQueue = deferred<void>();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      const routine = await store.add({ ...TEST_OWNER,
        trigger: "schedule", execution: "notification-only", notificationTitle: "Reminder", schedule: { at },
      });
      const scheduler = new RoutinesScheduler(store, async () => []);
      const onFire = vi.fn();
      scheduler.onNotification(onFire);

      const held = withInProcessFileQueue(join(dir, "routines.json"), () => releaseQueue.promise);
      vi.setSystemTime(slot);
      const pause = store.pause(routine.id, "user");
      scheduler.start();
      releaseQueue.resolve();
      await Promise.all([held, pause, scheduler.stop()]);
      await withInProcessFileQueue(join(dir, "routines.json"), async () => {});

      const paused = store.list().find(({ id }) => id === routine.id);
      expect(paused?.pausedAt).toBe(at);
      expect(onFire).not.toHaveBeenCalled();
      vi.setSystemTime(start);
      await store.resume(routine.id);
      vi.setSystemTime(slot);
      await scheduler.checkAndFire();

      expect({ missedAt: paused?.missedAt, dispatches: onFire.mock.calls.length }).toEqual({ missedAt: at, dispatches: 0 });
    } finally {
      releaseQueue.resolve();
      vi.useRealTimers();
    }
  }));

  it("fires onNotification handler for notification-only routine", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: pastIso() },
      notificationTitle: "test notif",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onNotification(({ routine }) => { fired.push(routine.id); });

    await scheduler.checkAndFire();
    expect(fired).toHaveLength(1);
  }));

  it("does not fire onLlmSession for notification-only routine", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: pastIso() },
      notificationTitle: "test notif",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    const llmFired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { llmFired.push(routine.id); });

    await scheduler.checkAndFire();
    expect(llmFired).toHaveLength(0);
  }));
});

describe("RoutinesScheduler — future routine not fired", () => {
  it("does not fire routines scheduled in the future", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "future notif",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onNotification(({ routine }) => { fired.push(routine.id); });

    await scheduler.checkAndFire();
    expect(fired).toHaveLength(0);
  }));
});

describe("RoutinesScheduler — markFired persistence", () => {
  it("updates lastFiredAt and dismisses one-shot routine after fire", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: pastIso(), repeat: { kind: "none" } },
      notificationTitle: "one-shot",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    await scheduler.checkAndFire();

    // Routine should now be dismissed (one-shot)
    expect(store.listActive()).toHaveLength(0);
    expect(store.list()[0].lastFiredAt).toBeTruthy();
  }));
});

describe("RoutinesScheduler — dispatchNow (trigger-now IPC)", () => {
  it("running a one-shot before its time keeps it listed, projected and still fires at its slot", withRoutinesStore(async ({ store }) => {
    const now = Date.parse("2026-09-26T09:00:00Z");
    const slot = now + 60_000;
    const at = new Date(slot).toISOString();
    vi.setSystemTime(now);
    try {
      const r = await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at, repeat: { kind: "none" } },
        notificationTitle: "manual trigger",
      });
      const scheduler = new RoutinesScheduler(store, async () => []);
      const fired: string[] = [];
      scheduler.onNotification(({ routine }) => { fired.push(routine.id); });

      expect(await scheduler.dispatchNow(r.id)).toBe(true);
      expect(fired).toEqual([r.id]);
      const active = store.listActive();
      expect(active).toEqual([expect.objectContaining({ id: r.id, lastFiredAt: new Date(now).toISOString() })]);
      expect(listRoutineOccurrences(active, { from: now, to: slot + 1, now })).toEqual([{ routineId: r.id, at, status: "scheduled" }]);

      await scheduler.checkAndFire();
      expect(fired).toEqual([r.id]);
      vi.setSystemTime(slot);
      await scheduler.checkAndFire();
      await scheduler.checkAndFire();
      expect(fired).toEqual([r.id, r.id]);
      expect(store.listActive()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  }));

  it("dispatchNow returns false for unknown id", withRoutinesStore(async ({ store }) => {
    const scheduler = new RoutinesScheduler(store, async () => []);
    const ok = await scheduler.dispatchNow("nonexistent-id");
    expect(ok).toBe(false);
  }));

  it("dispatchNow updates lastFiredAt", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso(), repeat: { kind: "daily" } },
      notificationTitle: "daily triggered manually",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);
    scheduler.onNotification(() => {});
    await scheduler.dispatchNow(r.id);

    const updated = store.list().find((x) => x.id === r.id);
    expect(updated?.lastFiredAt).toBeTruthy();
  }));
});

describe("RoutinesScheduler — per-tick error isolation", () => {
  it("checkAndFire resolves even when a handler throws", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: pastIso() },
      notificationTitle: "routine 1",
    });

    const scheduler = new RoutinesScheduler(store, async () => []);

    // Handler always throws — checkAndFire should still resolve (not reject).
    scheduler.onNotification(() => {
      throw new Error("simulated handler error");
    });

    // Promise must resolve (not reject) — per-handler errors are swallowed.
    await expect(scheduler.checkAndFire()).resolves.toBeUndefined();
  }));
});

describe("scheduled routine plugin availability", () => {
  const scope = (ids: string[]) => ({ pluginIds: { mode: "allow" as const, ids }, forcedPluginIds: [], directories: [] });

  it("keeps a missing one-shot pending across reload, then fires after installation", withRoutinesStore(async ({ store }) => {
    const routine = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "summarize", schedule: { at: pastIso() }, scope: scope(["absent-plugin"]) });
    let installed: string[] = [];
    const scheduler = new RoutinesScheduler(store, async () => installed);
    const fired = vi.fn();
    scheduler.onLlmSession(fired);
    await scheduler.checkAndFire();
    await store.load();
    expect(store.listActive()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ lastSkippedReason: "plugins-missing", needsAttention: { missingPluginIds: ["absent-plugin"] } });
    expect(store.list()[0].lastFiredAt).toBeUndefined();
    expect(store.list()[0].lastRoutineSessionId).toBeUndefined();
    expect(fired).not.toHaveBeenCalled();
    await scheduler.checkAndFire();
    expect(store.list()[0]?.runs).toEqual([
      { routineId: routine.id, firedAt: expect.any(String), status: "skipped", reason: { code: "plugins-missing" }, owningChatId: null },
    ]);
    expect(await scheduler.dispatchNow(routine.id)).toBe("plugins-missing");
    expect(store.list()[0]?.runs).toHaveLength(2);
    installed = ["absent-plugin"];
    await scheduler.checkAndFire();
    expect(fired).toHaveBeenCalledTimes(1);
    expect(store.list()[0].needsAttention).toBeUndefined();
    expect(store.list()[0].lastSkippedReason).toBeUndefined();
    expect(store.listActive()).toEqual([]);
  }));

  it("keeps a one-shot due after an early manual run with a later history timestamp", withRoutinesStore(async ({ store, dir }) => {
    const at = "2026-09-26T10:00:00.000Z";
    const late = "2026-09-26T10:01:00.000Z";
    const early = "2026-09-26T09:59:00.000Z";
    vi.setSystemTime(new Date(late));
    try {
      const routine = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session",
        prePrompt: "summarize", schedule: { at }, scope: scope(["required-plugin"]) });
      let installed: string[] = [];
      const fired = vi.fn();
      const startScheduler = (current: RoutinesStore) => {
        const scheduler = new RoutinesScheduler(current, async () => installed);
        scheduler.onLlmSession(fired);
        return scheduler;
      };
      const scheduler = startScheduler(store);
      await scheduler.checkAndFire();
      expect(store.list()[0]?.runs?.at(-1)).toMatchObject({ firedAt: late, status: "skipped", reason: { code: "plugins-missing" } });
      expect(fired).not.toHaveBeenCalled();

      vi.setSystemTime(new Date(early));
      installed = ["required-plugin"];
      expect(await scheduler.dispatchNow(routine.id)).toBe(true);
      const manualFire = "2026-09-26T10:01:00.001Z";
      expect(store.list()[0].lastFiredAt).toBe(manualFire);
      await store.recordRunOutcome(routine.id, manualFire, { ok: true });

      vi.setSystemTime(new Date(at));
      const reopened = new RoutinesStore(join(dir, "routines.json"));
      await reopened.load();
      await startScheduler(reopened).checkAndFire();
      expect(fired).toHaveBeenCalledTimes(2);
      const scheduledFire = "2026-09-26T10:01:00.002Z";
      expect(reopened.list()[0].lastFiredAt).toBe(scheduledFire);
      // A failure puts the routine back on the active list, so dismissal cannot mask a duplicate.
      await reopened.recordRunOutcome(routine.id, scheduledFire, { ok: false, kind: "error", reason: "failed" });

      const restarted = new RoutinesStore(join(dir, "routines.json"));
      await restarted.load();
      expect(restarted.listActive()).toHaveLength(1);
      await startScheduler(restarted).checkAndFire();
      expect(fired).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  }));

  it("runs a partial one-shot once and leaves its missing ids visible and removable", withRoutinesStore(async ({ store }) => {
    const routine = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "summarize", schedule: { at: pastIso() }, scope: scope(["installed-plugin", "absent-plugin"]) });
    const scheduler = new RoutinesScheduler(store, async () => ["installed-plugin"]);
    const fired = vi.fn();
    scheduler.onLlmSession(fired);
    await scheduler.checkAndFire();
    await store.load();
    await scheduler.checkAndFire();
    expect(fired).toHaveBeenCalledTimes(1);
    expect(store.listActive()[0]).toMatchObject({ needsAttention: { missingPluginIds: ["absent-plugin"] } });
    expect(store.list()[0].lastFiredAt).toBeTruthy();
    expect(store.list()[0].lastSkippedReason).toBeUndefined();
    const copy = store.listActive()[0];
    copy.needsAttention!.missingPluginIds.push("unwanted-id");
    expect(store.listActive()[0].needsAttention?.missingPluginIds).toEqual(["absent-plugin"]);
    expect(await store.remove(routine.id)).toBe(true);
    expect(store.listActive()).toEqual([]);
  }));

  it("advances skipped repeating occurrences without replacing an earlier result", async () => {
    const { store, cleanup } = tempRoutinesStore();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T09:00:00Z"));
    try {
      const routine = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "summarize", schedule: { at: new Date().toISOString(), repeat: { kind: "daily" } }, scope: scope(["absent-plugin"]) });
      await store.update(routine.id, { lastFiredAt: "2026-09-25T09:00:00.000Z", lastRoutineSessionId: "previous-session" });
      const scheduler = new RoutinesScheduler(store, async () => []);
      await scheduler.checkAndFire();
      expect(store.list()[0]).toMatchObject({
        lastSkippedReason: "plugins-missing", lastFiredAt: "2026-09-25T09:00:00.000Z", lastRoutineSessionId: "previous-session",
        schedule: { at: "2026-09-27T09:00:00.000Z" },
      });
      const snapshot = store.list();
      await scheduler.checkAndFire();
      expect(store.list()).toEqual(snapshot);
    } finally { vi.useRealTimers(); await cleanup(); }
  });

  it("deduplicates a skipped cron minute after reload and clears the skip on the next successful fire", async () => {
    const { store, cleanup } = tempRoutinesStore();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T09:00:00Z"));
    try {
      await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "summarize", schedule: { repeat: { kind: "cron", expression: "* * * * *" } }, scope: scope(["installed-later"]) });
      let installed: string[] = [];
      const readInstalled = vi.fn(async () => installed);
      const scheduler = new RoutinesScheduler(store, readInstalled);
      const fired = vi.fn();
      scheduler.onLlmSession(fired);
      await scheduler.checkAndFire();
      await store.load();
      expect(store.list()[0].lastSkippedMinuteUTC).toBe("2026-09-26T09:00Z");
      expect(store.list()[0].lastFiredMinuteUTC).toBeUndefined();
      installed = ["installed-later"];
      await scheduler.checkAndFire();
      expect(readInstalled).toHaveBeenCalledTimes(1);
      expect(fired).not.toHaveBeenCalled();
      vi.setSystemTime(new Date("2026-09-26T09:01:00Z"));
      await scheduler.checkAndFire();
      expect(fired).toHaveBeenCalledTimes(1);
      expect(store.list()[0].needsAttention).toBeUndefined();
      expect(store.list()[0].lastSkippedMinuteUTC).toBeUndefined();
    } finally { vi.useRealTimers(); await cleanup(); }
  });

  it.each([undefined, { mode: "deny-all" as const }, { mode: "inherit" as const }, { mode: "allow" as const, ids: [] }])("does not require plugins for scope %j", async (pluginIds) => {
    const { store, cleanup } = tempRoutinesStore();
    try {
      await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "summarize", schedule: { at: pastIso() }, ...(pluginIds ? { scope: { pluginIds, forcedPluginIds: [], directories: [] } } : {}) });
      const readInstalled = vi.fn(async () => []);
      const scheduler = new RoutinesScheduler(store, readInstalled);
      const fired = vi.fn(); scheduler.onLlmSession(fired);
      await scheduler.checkAndFire();
      expect(fired).toHaveBeenCalledTimes(1);
      expect(readInstalled).not.toHaveBeenCalled();
    } finally { await cleanup(); }
  });

  it("does not gate notification-only routines on plugin availability", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Notice", schedule: { at: pastIso() }, scope: scope(["absent-plugin"]) });
    const readInstalled = vi.fn(async () => []);
    const scheduler = new RoutinesScheduler(store, readInstalled);
    const fired = vi.fn(); scheduler.onNotification(fired);
    await scheduler.checkAndFire();
    expect(fired).toHaveBeenCalledTimes(1);
    expect(readInstalled).not.toHaveBeenCalled();
  }));

  it("does not invent missing-plugin state or consume an occurrence on registry read failure", withRoutinesStore(async ({ store }) => {
    await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "summarize", schedule: { at: pastIso() }, scope: scope(["unknown-plugin"]) });
    const scheduler = new RoutinesScheduler(store, async () => { throw new Error("registry unavailable"); });
    const before = store.list(); const fired = vi.fn(); scheduler.onLlmSession(fired);
    await scheduler.checkAndFire();
    expect(store.list()).toEqual(before);
    expect(fired).not.toHaveBeenCalled();
  }));
});
