import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { TEST_OWNER } from "./routines-fixture.js";
// Schedule panel store contract: project scope, creator, user edits, pause and resume.
import { withRoutinesStore } from "./support/routines-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RoutinesStore } from "../routines-store.js";
import { RoutinesScheduler, type LlmSessionHandler } from "../routines-scheduler.js";
import { futureIso, pastIso } from "./routines-fixture.js";

withSourceHostResources();

const HOUR = 60 * 60 * 1000;

describe("RoutinesStore — project scope and creator", () => {
  it("persists projectRoot and createdBy, and requires both on add", withRoutinesStore(async ({ store, dir }) => {
    const scoped = await store.add({
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "n",
      projectRoot: "/work/checkout",
      createdBy: "agent",
    });
    expect(scoped.projectRoot).toBe("/work/checkout");
    expect(scoped.createdBy).toBe("agent");
    const base = { trigger: "schedule" as const, execution: "notification-only" as const, schedule: { at: futureIso() }, notificationTitle: "m" };
    await expect(store.add({ ...base, createdBy: "user" } as never)).rejects.toThrow(/projectRoot/);
    await expect(store.add({ ...base, projectRoot: "  ", createdBy: "user" })).rejects.toThrow(/projectRoot/);
    await expect(store.add({ ...base, projectRoot: "/p" } as never)).rejects.toThrow(/createdBy/);
    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    expect(reloaded.list().find((r) => r.id === scoped.id)).toMatchObject({ projectRoot: "/work/checkout", createdBy: "agent" });
  }));

  it("filters by project; only records stored before projects existed show in every project", withRoutinesStore(async ({ store, dir }) => {
    const a = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", schedule: { at: futureIso() }, notificationTitle: "a", projectRoot: "/p/a" });
    await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", schedule: { at: futureIso() }, notificationTitle: "b", projectRoot: "/p/b" });
    const file = join(dir, "routines.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.routines.push({ id: "legacy", trigger: "schedule", execution: "notification-only", notificationTitle: "legacy", schedule: { at: futureIso() }, createdAt: new Date().toISOString() });
    writeFileSync(file, JSON.stringify(raw));
    const reloaded = new RoutinesStore(file);
    await reloaded.load();
    const ids = reloaded.listForDisplay({ projectRoot: "/p/a/" }).routines.map((r) => r.id).sort();
    expect(ids).toEqual([a.id, "legacy"].sort());
  }));

  it("rejects a stored record with an unknown pausedBy", withRoutinesStore(async ({ store, dir }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", schedule: { at: futureIso() }, notificationTitle: "x" });
    const file = join(dir, "routines.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.routines[0].pausedAt = new Date().toISOString();
    raw.routines[0].pausedBy = "plugin";
    writeFileSync(file, JSON.stringify(raw));
    const reloaded = new RoutinesStore(file);
    await reloaded.load();
    expect(reloaded.list().map((x) => x.id)).not.toContain(r.id);
  }));
});

describe("RoutinesStore — add refuses values a later read would drop", () => {
  it("refuses an unknown trigger or execution instead of accepting and later dropping it", withRoutinesStore(async ({ store }) => {
    const base = { ...TEST_OWNER, schedule: { at: futureIso() }, notificationTitle: "n" };
    await expect(store.add({ ...base, trigger: "hourly", execution: "notification-only" } as never)).rejects.toThrow(/trigger/);
    await expect(store.add({ ...base, trigger: "schedule", execution: "webhook" } as never)).rejects.toThrow(/execution/);
    expect(store.list()).toEqual([]);
  }));
});

describe("RoutinesStore — edit", () => {
  it("changes title, prompt and schedule with the same validation as add", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: futureIso(), repeat: { kind: "daily" } }, prePrompt: "old", title: "Old" });
    const at = futureIso(3 * HOUR);
    const edited = await store.edit(r.id, { title: "New", prePrompt: "new prompt", schedule: { at, repeat: { kind: "weekly" } } });
    expect(edited).toMatchObject({ title: "New", prePrompt: "new prompt", schedule: { at, repeat: { kind: "weekly" } } });
    await expect(store.edit(r.id, { prePrompt: "  " })).rejects.toThrow(/prePrompt/);
    await expect(store.edit(r.id, { schedule: { repeat: { kind: "cron", expression: "nope" } } })).rejects.toThrow(/cron/);
    await expect(store.edit(r.id, { schedule: { repeat: { kind: "daily" } } })).rejects.toThrow(/schedule.at is required/);
    expect(store.list().find((x) => x.id === r.id)?.prePrompt).toBe("new prompt");
  }));

  it("clears the title with null and refuses a shutdown item's schedule", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: futureIso() }, prePrompt: "p", title: "T" });
    expect((await store.edit(r.id, { title: null }))?.title).toBeUndefined();
    const s = await store.add({ ...TEST_OWNER, trigger: "shutdown", execution: "llm-session", prePrompt: "p" });
    await expect(store.edit(s.id, { schedule: { at: futureIso() } })).rejects.toThrow(/shutdown/);
  }));

  it("returns null for an unknown or dismissed item", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: futureIso() }, prePrompt: "p" });
    await store.dismiss(r.id);
    expect(await store.edit(r.id, { title: "x" })).toBeNull();
    expect(await store.edit("missing", { title: "x" })).toBeNull();
  }));
});

describe("RoutinesStore — edit keeps the series honest", () => {
  it("a fired one-shot whose time is edited can fire again", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: pastIso() }, prePrompt: "p" });
    await store.update(r.id, { lastFiredAt: pastIso(-60_000) });
    await store.edit(r.id, { schedule: { at: pastIso(), repeat: { kind: "none" } } });
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    await scheduler.checkAndFire();
    expect(fired).toEqual([r.id]);
  }));

  it("re-saving the same cron keeps its minute key; a new cron drops it", withRoutinesStore(async ({ store }) => {
    const schedule = { repeat: { kind: "cron" as const, expression: "0 9 * * *" } };
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule, prePrompt: "p" });
    await store.update(r.id, { lastFiredMinuteUTC: "2026-11-04T00:00Z" });
    expect((await store.edit(r.id, { title: "t", schedule }))?.lastFiredMinuteUTC).toBe("2026-11-04T00:00Z");
    expect((await store.edit(r.id, { schedule: { repeat: { kind: "cron", expression: "0 10 * * *" } } }))?.lastFiredMinuteUTC).toBeUndefined();
  }));
});

describe("RoutinesScheduler — state changed during a scan", () => {
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  }

  it("records paused misses while another routine's plugin check is blocked", withRoutinesStore(async ({ store }) => {
    const start = Date.now();
    const at = new Date(start + HOUR).toISOString();
    const input = { ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at } } as const;
    const pluginCheckStarted = gate();
    const pluginCheck = gate();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      await store.add({ ...input, scope: { pluginIds: { mode: "allow", ids: ["calendar"] }, forcedPluginIds: [], directories: [] } });
      const paused = await store.add(input);
      await store.pause(paused.id, "user");
      vi.setSystemTime(start + HOUR);
      const scheduler = new RoutinesScheduler(store, async () => {
        pluginCheckStarted.open();
        await pluginCheck.opened;
        return ["calendar"];
      });
      const dispatched = vi.fn();
      scheduler.onLlmSession(dispatched);
      scheduler.start();
      try {
        await pluginCheckStarted.opened;
        vi.setSystemTime(start);
        expect((await store.resume(paused.id))?.missedAt).toBe(at);
      } finally {
        vi.setSystemTime(start + HOUR);
        pluginCheck.open();
        await scheduler.stop();
        await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(1));
      }
    } finally {
      vi.useRealTimers();
    }
  }));

  it("does not fire an item paused while the plugin check was in flight", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: pastIso() }, prePrompt: "p",
      scope: { pluginIds: { mode: "allow", ids: ["calendar"] }, forcedPluginIds: [], directories: [] } });
    const g = gate();
    const scheduler = new RoutinesScheduler(store, async () => { await g.opened; return ["calendar"]; });
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    const scan = scheduler.checkAndFire();
    await store.pause(r.id, "user");
    g.open();
    await scan;
    expect(fired).toEqual([]);
    expect(store.list()[0]?.lastFiredAt).toBeUndefined();
  }));

  it("does not fire a one-shot edited to a later time while the scan was in flight", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: pastIso() }, prePrompt: "p",
      scope: { pluginIds: { mode: "allow", ids: ["calendar"] }, forcedPluginIds: [], directories: [] } });
    const g = gate();
    const scheduler = new RoutinesScheduler(store, async () => { await g.opened; return ["calendar"]; });
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    const scan = scheduler.checkAndFire();
    await store.edit(r.id, { schedule: { at: futureIso(HOUR) } });
    g.open();
    await scan;
    expect(fired).toEqual([]);
    expect(store.listActive().map((x) => x.id)).toEqual([r.id]);
  }));

  it("does not fire a one-shot twice when two passes overlap", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: pastIso() }, prePrompt: "p" });
    const fired = await store.markFired(r.id, [], { scheduled: true });
    expect(fired).not.toBeNull();
    // A failed one-shot is restored from dismissal for review; it must still not be due again.
    await store.recordRunOutcome(r.id, fired!.lastFiredAt!, { ok: false, kind: "error", reason: "429" });
    expect(store.listActive().map((x) => x.id)).toEqual([r.id]);
    expect(await store.markFired(r.id, [], { scheduled: true })).toBeNull();
  }));
});

describe("RoutinesStore — pause and resume", () => {
  it("pause records who paused it; a paused item is not due and cannot be run now", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: pastIso() }, prePrompt: "p" });
    const paused = await store.pause(r.id, "user");
    expect(paused?.pausedBy).toBe("user");
    expect(paused?.pausedAt).toBeTruthy();
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    await scheduler.checkAndFire();
    expect(fired).toEqual([]);
    expect(await scheduler.dispatchNow(r.id)).toBe("paused");
    expect(fired).toEqual([]);
  }));

  it("resume advances a repeating item past now so paused occurrences do not catch up", withRoutinesStore(async ({ store }) => {
    const at = new Date(Date.now() - 3 * 24 * HOUR).toISOString();
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at, repeat: { kind: "daily" } }, prePrompt: "p" });
    await store.pause(r.id, "user");
    const resumed = await store.resume(r.id);
    expect(resumed?.pausedAt).toBeUndefined();
    expect(resumed?.pausedBy).toBeUndefined();
    expect(Date.parse(resumed!.schedule!.at!)).toBeGreaterThan(Date.now());
    // The first daily slot strictly after now: three days back plus one.
    expect(Date.parse(resumed!.schedule!.at!) - Date.parse(at)).toBe(4 * 24 * HOUR);
  }));

  it("resume does not catch up an overdue one-shot; run-now still runs it", withRoutinesStore(async ({ store }) => {
    const at = pastIso();
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at }, prePrompt: "p" });
    await store.pause(r.id, "user");
    const resumed = await store.resume(r.id);
    expect(resumed?.schedule?.at).toBe(new Date(at).toISOString());
    expect(resumed?.resumedAt).toBeTruthy();
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    await scheduler.checkAndFire();
    expect(fired).toEqual([]);
    expect(await scheduler.dispatchNow(r.id)).toBe(true);
    expect(fired).toEqual([r.id]);
  }));

  it("a one-shot rescheduled after resume fires at its new time", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", schedule: { at: pastIso(-5_000) }, prePrompt: "p" });
    await store.pause(r.id, "user");
    await store.resume(r.id);
    await store.edit(r.id, { schedule: { at: new Date(Date.now() + 50).toISOString() } });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    await scheduler.checkAndFire();
    expect(fired).toEqual([r.id]);
  }));
});

describe("RoutinesStore — a re-save that only looks different is not a new schedule", () => {
  // One minute for the whole row: a run that crosses into the next one fires again, and rightly.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("re-saving a cron item with reordered keys does not fire the same minute twice", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p",
      schedule: { repeat: { kind: "cron", expression: "* * * * *" } } });
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    await scheduler.checkAndFire();
    // The same schedule, keys in another order and the expression padded.
    await store.edit(r.id, { schedule: { repeat: { expression: " * * * * * ", kind: "cron" } as never } });
    await scheduler.checkAndFire();
    expect(fired).toHaveLength(1);
  }));

  it("re-saving a just-fired cron with an `at` added or only its spacing changed does not fire the same minute twice", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p",
      schedule: { repeat: { kind: "cron", expression: "* * * * *" } } });
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fired: string[] = [];
    scheduler.onLlmSession(({ routine }) => { fired.push(routine.id); });
    await scheduler.checkAndFire();
    // Cron ignores `at`, so adding one is not a new schedule.
    await store.edit(r.id, { schedule: { at: futureIso(HOUR), repeat: { kind: "cron", expression: "* * * * *" } } });
    await scheduler.checkAndFire();
    // Inner spacing is not a new schedule either.
    await store.edit(r.id, { schedule: { repeat: { kind: "cron", expression: "*  *   * *\t*" } } });
    await scheduler.checkAndFire();
    expect(fired).toHaveLength(1);
  }));

  it("re-saving a fired one-shot as {at, repeat: none} does not make it due again", withRoutinesStore(async ({ store }) => {
    const at = pastIso(-60_000);
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at } });
    const fired = await store.markFired(r.id);
    await store.recordRunOutcome(r.id, fired!.lastFiredAt!, { ok: false, kind: "error", reason: "429" });
    const edited = await store.edit(r.id, { schedule: { repeat: { kind: "none" }, at: new Date(Date.parse(at)).toISOString().replace("Z", "+00:00") } });
    expect(edited?.lastFiredAt).toBe(fired!.lastFiredAt);
    const scheduler = new RoutinesScheduler(store, async () => []);
    const runs: string[] = [];
    scheduler.onLlmSession(({ routine }) => { runs.push(routine.id); });
    await scheduler.checkAndFire();
    expect(runs).toEqual([]);
  }));

  it("a one-shot given a new time after resume is no longer missed", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at: pastIso(-60_000) } });
    await store.pause(r.id, "user");
    await store.resume(r.id);
    const edited = await store.edit(r.id, { schedule: { at: pastIso(-30_000) } });
    expect(edited?.resumedAt).toBeUndefined();
    const scheduler = new RoutinesScheduler(store, async () => []);
    const runs: string[] = [];
    scheduler.onLlmSession(({ routine }) => { runs.push(routine.id); });
    await scheduler.checkAndFire();
    expect(runs).toEqual([r.id]);
  }));

  it("run-now of an item dismissed while the plugin check was in flight does not fire", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at: futureIso(HOUR) },
      scope: { pluginIds: { mode: "allow", ids: ["calendar"] }, forcedPluginIds: [], directories: [] } });
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const scheduler = new RoutinesScheduler(store, async () => { await opened; return ["calendar"]; });
    const runs: string[] = [];
    scheduler.onLlmSession(({ routine }) => { runs.push(routine.id); });
    const now = scheduler.dispatchNow(r.id);
    await store.dismiss(r.id);
    open();
    expect(await now).toBe(false);
    expect(runs).toEqual([]);
  }));

  it("refuses a stored record whose title or schedule has the wrong shape", withRoutinesStore(async ({ store, dir }) => {
    await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at: futureIso() } });
    const file = join(dir, "routines.json");
    for (const bad of [{ title: 7 }, { prePrompt: ["x"] }, { schedule: { at: 5 } }, { schedule: { repeat: { kind: "hourly" } } }, { schedule: "daily" }]) {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      raw.routines = [{ ...raw.routines[0], id: "bad", ...bad }];
      writeFileSync(file, JSON.stringify(raw));
      const reloaded = new RoutinesStore(file);
      await reloaded.load();
      expect(reloaded.list(), JSON.stringify(bad)).toEqual([]);
    }
  }));
});

describe("RoutinesScheduler — runs in progress", () => {
  it("lists a run from its start until it stops", withRoutinesStore(async ({ store }) => {
    const scheduler = new RoutinesScheduler(store, async () => []);
    scheduler.markRunning("r1", "2026-11-05T00:00:00.000Z");
    expect(scheduler.runningNow()).toEqual([{ routineId: "r1", firedAt: "2026-11-05T00:00:00.000Z" }]);
    scheduler.markStopped("r1");
    expect(scheduler.runningNow()).toEqual([]);
  }));
});

describe("RoutinesStore — 대화에 연결", () => {
  const SESSION = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const connected = (extra: Record<string, unknown> = {}) => ({
    ...TEST_OWNER, trigger: "schedule" as const, execution: "llm-session" as const, prePrompt: "check the build",
    schedule: { at: futureIso(HOUR), repeat: { kind: "daily" as const } }, targetSessionId: SESSION, ...extra,
  });

  it("keeps the chat a run enters, only for an LLM item on a schedule", withRoutinesStore(async ({ store }) => {
    const r = await store.add(connected());
    expect(r.targetSessionId).toBe(SESSION);
    await expect(store.add(connected({ execution: "notification-only", prePrompt: undefined, notificationTitle: "n" }))).rejects.toThrow(/targetSessionId/);
    await expect(store.add(connected({ trigger: "shutdown", schedule: undefined }))).rejects.toThrow(/targetSessionId/);
    await expect(store.add(connected({ targetSessionId: "../escape" }))).rejects.toThrow(/targetSessionId/);
  }));

  it("isolates failed deletion recovery and stops trying after three restarts", withRoutinesStore(async ({ store, dir }) => {
    const otherChat = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";
    const affected = await store.add(connected());
    const other = await store.add(connected({ targetSessionId: otherChat }));
    const path = join(dir, "routines.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.pendingChatDeletions = [
      { chatId: SESSION, choice: "keep", scheduleIds: [affected.id] },
      { chatId: otherChat, choice: "delete", scheduleIds: [other.id], deleteScheduleIds: [other.id] },
    ];
    writeFileSync(path, JSON.stringify(file));
    const recover = vi.fn(async (id: string) => {
      if (id === SESSION) throw new Error("Cannot remove chat artifacts");
      return true;
    });

    for (const [attempts, failureCount] of [[1, 0], [2, 0], [3, 1], [3, 1]] as const) {
      const reopened = new RoutinesStore(path);
      await expect(reopened.recoverChatDeletions(
        async (id, reserve) => await reserve() ? recover(id) : undefined,
        () => false,
      )).resolves.toBe(failureCount);
      expect(JSON.parse(readFileSync(path, "utf8")).pendingChatDeletions).toEqual([
        expect.objectContaining({ chatId: SESSION, recoveryAttempts: attempts }),
      ]);
      expect(reopened.list()).toMatchObject([{ id: affected.id, chatDeletionStatus: failureCount ? "failed" : "finalizing" }]);
      expect(reopened.list()[0]?.targetSessionId).toBeUndefined();
      expect(await reopened.markFired(affected.id)).toBeNull();
    }
    expect(recover.mock.calls).toEqual([[SESSION], [otherChat], [SESSION], [SESSION]]);
  }));

  it("reports an unavailable deletion lease immediately without spending an attempt", withRoutinesStore(async ({ store, dir }) => {
    await store.add(connected());
    const path = join(dir, "routines.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.pendingChatDeletions = [{ chatId: SESSION, choice: "keep", scheduleIds: [] }];
    writeFileSync(path, JSON.stringify(file));
    const reopened = new RoutinesStore(path);
    await expect(reopened.recoverChatDeletions(async () => {
      throw new Error("Lease unavailable");
    }, () => true)).resolves.toBe(1);
    expect(JSON.parse(readFileSync(path, "utf8")).pendingChatDeletions).toEqual(file.pendingChatDeletions);
    expect(reopened.list()).toMatchObject([{ chatDeletionStatus: "failed" }]);
  }));

  it("skips an exhausted record that was settled while another conversation waited", withRoutinesStore(async ({ store, dir }) => {
    const other = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";
    await store.add(connected());
    const path = join(dir, "routines.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.pendingChatDeletions = [
      { chatId: SESSION, choice: "keep", scheduleIds: [] },
      { chatId: other, choice: "keep", scheduleIds: [], recoveryAttempts: 3 },
    ];
    writeFileSync(path, JSON.stringify(file));
    const reopened = new RoutinesStore(path);
    await expect(reopened.recoverChatDeletions(async (id, reserve) => {
      expect(id).toBe(SESSION);
      await reopened.deleteChat(other, async () => {}, () => false);
      expect(await reserve()).toBe(true);
      return false;
    }, () => true)).resolves.toBe(0);
    expect(reopened.isChatDeletionPending(other)).toBe(false);
  }));

  it("waits for the marker owner before releasing the schedule queue", withRoutinesStore(async ({ store }) => {
    const order: string[] = [];
    await store.pruneChatDeletionMarkers(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      order.push("retired");
    });
    order.push("released");
    expect(order).toEqual(["retired", "released"]);
  }));

  it("prunes old tombstones and keeps each kind of live reference protected from reuse", withRoutinesStore(async ({ store, dir }) => {
    const deliveryChat = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";
    const unfinishedChat = "3c5f39cb-3fb2-42e3-994f-1127e4ddb538";
    const unreferencedChat = "4c5f39cb-3fb2-42e3-994f-1127e4ddb538";
    const linked = await store.add(connected());
    const partial = await store.add(connected({ targetSessionId: undefined }));
    await store.markFired(partial.id);
    let reservedChat = "";
    await expect(store.createScheduleChat(partial.id, async (id) => {
      reservedChat = id;
      throw new Error("Interrupted");
    })).rejects.toThrow("Interrupted");
    await store.recordRunOutcome(linked.id, new Date().toISOString(), { ok: true }, undefined, deliveryChat, deliveryChat, "Chat");
    const path = join(dir, "routines.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.pendingChatDeletions = [{ chatId: unfinishedChat, choice: "keep", scheduleIds: [], recoveryAttempts: 3 }];
    writeFileSync(path, JSON.stringify(file));

    const memory = new MemoryManager({ aveDir: dir });
    try {
      const sessions = memory.sessions;
      const referenced = [SESSION, reservedChat, deliveryChat, unfinishedChat];
      for (const id of [...referenced, unreferencedChat]) {
        await sessions.saveSession(id, []);
        await sessions.deleteSession(id);
      }
      const reopened = new RoutinesStore(path);
      await reopened.pruneChatDeletionMarkers((ids) => sessions.pruneSessionDeletionMarkers(ids));
      for (const id of referenced) {
        expect(sessions.wasSessionDeleted(id)).toBe(true);
        await expect(sessions.saveSession(id, [])).rejects.toThrow("Conversation was deleted");
      }
      expect(sessions.wasSessionDeleted(unreferencedChat)).toBe(false);
      await expect(sessions.saveSession(unreferencedChat, [])).resolves.toBeUndefined();
    } finally {
      memory.sessions.closeSearchIndex();
    }
  }));

  it("keeps schedules running on headless delete and drops only deliveries owned by the deleted chat", withRoutinesStore(async ({ store, dir }) => {
    const otherChat = "2c5f39cb-3fb2-42e3-994f-1127e4ddb538";
    const routine = await store.add(connected());
    const other = await store.add(connected({ targetSessionId: otherChat }));
    const firedAt = new Date().toISOString();
    await store.recordRunOutcome(routine.id, firedAt, { ok: true }, undefined, SESSION, SESSION, "Deleted chat");
    await store.recordRunOutcome(other.id, firedAt, { ok: true }, undefined, otherChat, otherChat, "Other chat");
    const memory = new MemoryManager({ aveDir: dir });
    try {
      memory.sessions.setSessionDeletingHandler((id, remove) => store.deleteChat(id, remove, () => memory.sessions.hasSessionTranscript(id)));
      await memory.sessions.saveSession(SESSION, []);
      await memory.sessions.deleteSession(SESSION);
      expect(memory.sessions.hasSessionTranscript(SESSION)).toBe(false);
    } finally {
      memory.sessions.closeSearchIndex();
    }
    expect(store.listPendingChatDeliveries().map(({ run }) => run.owningChatId)).toEqual([otherChat]);
    expect(store.list().find(({ id }) => id === routine.id)?.targetSessionId).toBeUndefined();
    expect(store.list().find(({ id }) => id === other.id)?.targetSessionId).toBe(otherChat);
    const scheduler = new RoutinesScheduler(store, async () => []);
    const fire = vi.fn<LlmSessionHandler>();
    scheduler.onLlmSession(fire);
    expect(await scheduler.dispatchNow(routine.id)).toBe(true);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ routine: expect.objectContaining({ id: routine.id }) });
    expect(fire.mock.calls[0]?.[0].routine.targetSessionId).toBeUndefined();
  }));

  it("relinking or unlinking clears legacy orphan state without replaying missed runs", withRoutinesStore(async ({ store, dir }) => {
    const oneShot = await store.add(connected({ schedule: { at: pastIso(-60_000) } }));
    const daily = await store.add(connected({ schedule: { at: pastIso(-3 * HOUR), repeat: { kind: "daily" } } }));
    const file = join(dir, "routines.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    for (const routine of persisted.routines) routine.orphanedAt = new Date().toISOString();
    writeFileSync(file, JSON.stringify(persisted));
    await store.load();
    const relinked = await store.edit(oneShot.id, { targetSessionId: "3d6a4adc-4ac3-43f4-a05a-2238f5eec649" });
    expect(relinked?.missedAt).toEqual(expect.any(String));
    expect(relinked?.oneShotSlotConsumed).toBeUndefined();
    expect(relinked?.orphanedAt).toBeUndefined();
    expect(relinked?.targetSessionId).toBe("3d6a4adc-4ac3-43f4-a05a-2238f5eec649");
    const unlinked = await store.edit(daily.id, { targetSessionId: null });
    expect(unlinked?.orphanedAt).toBeUndefined();
    expect(unlinked?.targetSessionId).toBeUndefined();
    expect(Date.parse(unlinked!.schedule!.at!)).toBeGreaterThan(Date.now());
    const scheduler = new RoutinesScheduler(store, async () => []);
    const runs: string[] = [];
    scheduler.onLlmSession(({ routine }) => { runs.push(routine.id); });
    await scheduler.checkAndFire();
    // The one-shot passed while its chat was gone: it is missed, not replayed.
    expect(runs).toEqual([]);
  }));

  it("records a fire its busy chat could not take as skipped, keeps a one-shot visible, and clears on the next fire", withRoutinesStore(async ({ store, dir }) => {
    const oneShot = await store.add(connected({ schedule: { at: pastIso(-60_000) } }));
    const fired = await store.markFired(oneShot.id);
    expect(fired?.dismissedAt).toBeDefined();
    expect((await store.markChatBusy(oneShot.id, "1999-01-01T00:00:00.000Z", null))?.lastSkippedReason).toBeUndefined();
    const skipped = await store.markChatBusy(oneShot.id, fired!.lastFiredAt!, null);
    expect(skipped).toMatchObject({ lastSkippedReason: "chat-busy" });
    expect(skipped?.dismissedAt).toBeUndefined();
    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    expect(reloaded.list().find((x) => x.id === oneShot.id)?.lastSkippedReason).toBe("chat-busy");
    const daily = await store.add(connected({ schedule: { at: pastIso(-3 * HOUR), repeat: { kind: "daily" } } }));
    const first = await store.markFired(daily.id);
    await store.markChatBusy(daily.id, first!.lastFiredAt!, null);
    await store.edit(daily.id, { schedule: { at: pastIso(-60_000), repeat: { kind: "daily" } } });
    expect((await store.markFired(daily.id))?.lastSkippedReason).toBeUndefined();
  }));

  it("deletes confirmed schedules and durably unlinks items added after confirmation", withRoutinesStore(async ({ store, dir }) => {
    const confirmed = await store.add(connected());
    const addedLater = await store.add(connected());
    const memory = new MemoryManager({ aveDir: dir });
    try {
      await memory.sessions.saveSession(SESSION, []);
      await store.deleteChat(SESSION, () => memory.sessions.deleteSession(SESSION), () => memory.sessions.hasSessionTranscript(SESSION), new Set([confirmed.id]));
      const reopened = new RoutinesStore(join(dir, "routines.json"), (id) => memory.sessions.wasSessionDeleted(id));
      await reopened.load();
      expect(reopened.list().map(({ id }) => id)).toEqual([addedLater.id]);
      expect(reopened.list()[0]?.targetSessionId).toBeUndefined();
      await expect(reopened.add(connected())).rejects.toThrow("chat-not-found");
      await expect(reopened.edit(addedLater.id, { targetSessionId: SESSION })).rejects.toThrow("chat-not-found");
    } finally {
      memory.sessions.closeSearchIndex();
    }
  }));
});
