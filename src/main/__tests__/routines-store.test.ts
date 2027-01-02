import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { TEST_OWNER } from "./routines-fixture.js";
import { withRoutinesStore } from "./support/routines-store.js";
import { describe, it, expect, vi } from "vitest";
import { deferred, withTz } from "../../__tests__/test-helpers.js";
import { mkdirSync, symlinkSync, unlinkSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { RoutinesStore, savedOwnAddressesOf, MAX_PERSISTED_ROUTINES, MAX_LLM_SESSION_ROUTINES, MAX_CRON_EXPR_LENGTH, MAX_ROUTINE_SOURCE_LENGTH, MAX_ROUTINE_FAILURE_REASON_LENGTH } from "../routines-store.js";
import { futureIso, pastIso, tempRoutinesStore } from "./routines-fixture.js";
import { withInProcessFileQueue } from "../../lib/with-file-lock.js";
import { listRoutineOccurrences } from "../../routines/occurrences.js";
import { mintHostDecisionProof } from "../workflow-template-decision.js";

withSourceHostResources();

describe("RoutinesStore v2 — basic persistence", () => {
  it("adds a notification-only routine and reads it back", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "test",
    });
    expect(r.id).toBeTruthy();
    expect(store.listActive()).toHaveLength(1);
    expect(r.scope?.pluginIds).toEqual({ mode: "deny-all" });
  }));

  it("adds an llm-session routine", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "llm-session",
      schedule: { at: futureIso(), repeat: { kind: "daily" } },
      prePrompt: "daily briefing",
      title: "Daily",
    });
    expect(r.execution).toBe("llm-session");
    expect(r.prePrompt).toBe("daily briefing");
  }));

  it("persists the exact last routine session id and clears it on the next fire", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "llm-session",
      schedule: { at: futureIso(), repeat: { kind: "daily" } },
      prePrompt: "daily briefing",
      title: "Daily",
    });

    const updated = await store.update(r.id, { lastRoutineSessionId: "routine-session-1" });
    expect(updated?.lastRoutineSessionId).toBe("routine-session-1");
    expect(store.list()[0].lastRoutineSessionId).toBe("routine-session-1");

    const fired = await store.markFired(r.id);
    expect(fired?.lastRoutineSessionId).toBeUndefined();
    expect(store.list()[0].lastRoutineSessionId).toBeUndefined();

    const current = await store.update(r.id, { lastRoutineSessionId: "routine-session-2" });
    expect(current?.lastRoutineSessionId).toBe("routine-session-2");
    expect(store.list()[0].lastRoutineSessionId).toBe("routine-session-2");
  }));

  it("rejects non-canonical routine records with flat plugin scope fields", withRoutinesStore(async ({ store, dir }) => {
    writeFileSync(
      join(dir, "routines.json"),
      JSON.stringify({
        version: 2,
        routines: [{
          id: "legacy-scope",
          trigger: "schedule",
          execution: "notification-only",
          notificationTitle: "legacy",
          allowedPlugins: ["meeting"],
        }],
      }),
    );

    await store.load();

    expect(store.list()).toEqual([]);
  }));

  it("rejects non-canonical routine records with malformed scope shape", withRoutinesStore(async ({ store, dir }) => {
    writeFileSync(
      join(dir, "routines.json"),
      JSON.stringify({
        version: 2,
        routines: [{
          id: "bad-scope",
          trigger: "schedule",
          execution: "notification-only",
          notificationTitle: "bad",
          scope: {
            pluginIds: { mode: "allow", ids: "meeting" },
            forcedPluginIds: [],
            directories: [],
          },
        }],
      }),
    );

    await store.load();

    expect(store.list()).toEqual([]);
  }));

  it("holds back a stored routine whose plugin id the contract rejects while every valid routine loads", withRoutinesStore(async ({ store, dir }) => {
    const good = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Good", schedule: { at: futureIso() } });
    const legacy = {
      id: "legacy-scope",
      trigger: "schedule",
      execution: "notification-only",
      notificationTitle: "legacy",
      scope: {
        pluginIds: { mode: "allow", ids: ["sample-plugin", "Legacy.Plugin"] },
        forcedPluginIds: [],
        directories: [join(dir, "workspace", "a")],
      },
    };
    const path = join(dir, "routines.json");
    writeFileSync(path, `${JSON.stringify({ version: 2, routines: [good, legacy] }, null, 2)}\n`);
    const legacyText = JSON.stringify({ version: 2, routines: [legacy] }, null, 2).split("\n").slice(3, -2).join("\n");

    await store.load();
    expect(store.listActive().map((routine) => routine.id)).toEqual([good.id]);
    expect(store.listInvalid()).toEqual([{
      id: "legacy-scope",
      field: "scope.pluginIds.ids",
      value: "Legacy.Plugin",
      reason: "invalid-plugin-id",
    }]);
    expect(store.listForDisplay()).toEqual({ routines: store.listActive(), invalid: store.listInvalid() });

    // A write rewrites the valid records and carries the held-back one through unchanged.
    await store.dismiss(good.id);
    const afterWrite = JSON.parse(readFileSync(path, "utf8")) as { routines: unknown[] };
    expect(afterWrite.routines).toContainEqual(legacy);
    expect(readFileSync(path, "utf8")).toContain(legacyText);

    // Workspace removal proceeds on valid records and leaves the held-back one untouched.
    await expect(store.revokeWorkspaceRoot(join(dir, "workspace"))).resolves.toEqual({
      routinesUpdated: 0,
      directoriesRemoved: 0,
    });
    expect((JSON.parse(readFileSync(path, "utf8")) as { routines: unknown[] }).routines).toContainEqual(legacy);

    // The remove action deletes the held-back record.
    await expect(store.remove("legacy-scope")).resolves.toBe(true);
    expect(store.listInvalid()).toEqual([]);
    expect((JSON.parse(readFileSync(path, "utf8")) as { routines: Array<{ id: string }> }).routines.map((r) => r.id)).toEqual([good.id]);
  }));

  it("refuses to add a routine scoped to a plugin id the contract rejects", withRoutinesStore(async ({ store }) => {
    await expect(store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "scoped",
      scope: { pluginIds: { mode: "allow", ids: ["a_b"] }, forcedPluginIds: [], directories: [] },
    })).rejects.toThrow("must be valid plugin ids");
  }));
});

describe("RoutinesStore v2 — addresses of this computer in a task text", () => {
  it("count only in the text as the person saved it", withRoutinesStore(async ({ store, dir }) => {
    const task = { ...TEST_OWNER, trigger: "schedule" as const, execution: "llm-session" as const, schedule: { at: futureIso() }, prePrompt: "Check http://localhost:3000 and tell me" };
    const mine = await store.add({ ...task, createdBy: "user" });
    const proposed = await store.add({ ...task, createdBy: "agent" });
    const suggested = await store.add({ ...task, createdBy: "user", source: "suggestion:notes:daily" });
    expect([mine, proposed, suggested].map(savedOwnAddressesOf)).toEqual([["localhost 3000"], [], []]);
    const edit = async (id: string, patch: { title?: string; prePrompt?: string }, by?: "agent") => {
      const saved = await store.edit(id, patch, undefined, undefined, by);
      return saved && savedOwnAddressesOf(saved);
    };
    expect(await edit(proposed.id, { title: "x" })).toEqual([]);
    expect(await edit(proposed.id, { prePrompt: task.prePrompt })).toEqual(["localhost 3000"]);
    expect(await edit(mine.id, { title: "y" }, "agent")).toEqual(["localhost 3000"]);
    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    expect(reloaded.list().filter((row) => savedOwnAddressesOf(row).length > 0).map(({ id }) => id).sort()).toEqual([mine.id, proposed.id].sort());
    expect(await edit(mine.id, { prePrompt: "Check http://localhost:4000" }, "agent")).toEqual([]);
    expect(await edit(mine.id, { prePrompt: "Check http://localhost:4000" })).toEqual(["localhost 4000"]);
  }));
});

describe("RoutinesStore v2 — the files switch", () => {
  const scheduled = { ...TEST_OWNER, trigger: "schedule" as const, execution: "llm-session" as const, prePrompt: "tidy", schedule: { at: futureIso() } };

  it("is off unless it was set, and holds live for the project it was given for", withRoutinesStore(async ({ store, dir }) => {
    const off = await store.add(scheduled);
    const on = await store.add({ ...scheduled, changesProjectFiles: true });
    expect(off).not.toHaveProperty("changesProjectFiles");
    expect(on.changesProjectFiles).toBe(true);
    const root = scheduled.projectRoot;
    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    expect([off.id, on.id].map((id) => reloaded.changesProjectFiles(id, root))).toEqual([false, true]);
    expect(reloaded.changesProjectFiles(on.id, `${root}-other`)).toBe(false);
    await store.markFired(on.id);
    expect(store.changesProjectFiles(on.id, root)).toBe(true);
    await store.remove(on.id);
    expect(store.changesProjectFiles(on.id, root)).toBe(false);
  }));

  it("refuses it where no scheduled turn runs", withRoutinesStore(async ({ store }) => {
    await expect(store.add({ ...scheduled, execution: "notification-only", notificationTitle: "x", changesProjectFiles: true })).rejects.toThrow("changesProjectFiles");
    await expect(store.add({ ...scheduled, trigger: "shutdown", schedule: undefined, changesProjectFiles: true })).rejects.toThrow("changesProjectFiles");
  }));

  it("is turned on and off later by the person only", withRoutinesStore(async ({ store }) => {
    const { id, projectRoot } = await store.add(scheduled);
    await expect(store.edit(id, { changesProjectFiles: true }, undefined, undefined, "agent")).rejects.toThrow("only the person");
    expect(store.changesProjectFiles(id, projectRoot ?? "")).toBe(false);
    expect((await store.edit(id, { changesProjectFiles: true }))?.changesProjectFiles).toBe(true);
    expect(store.changesProjectFiles(id, projectRoot ?? "")).toBe(true);
    expect(await store.edit(id, { changesProjectFiles: false })).not.toHaveProperty("changesProjectFiles");
    const notice = await store.add({ ...scheduled, execution: "notification-only", notificationTitle: "x" });
    await expect(store.edit(notice.id, { changesProjectFiles: true })).rejects.toThrow("changesProjectFiles");
  }));

  it("ends when an agent rewrites the task, not when the person does", withRoutinesStore(async ({ store }) => {
    const { id } = await store.add({ ...scheduled, changesProjectFiles: true });
    expect((await store.edit(id, { prePrompt: "by the person" }))?.changesProjectFiles).toBe(true);
    expect((await store.edit(id, { title: "New title", prePrompt: "by the person" }, undefined, undefined, "agent"))?.changesProjectFiles).toBe(true);
    expect(await store.edit(id, { prePrompt: "by an agent" }, undefined, undefined, "agent")).not.toHaveProperty("changesProjectFiles");
  }));
});

describe("RoutinesStore v2 — cap enforcement", () => {
  it("rejects after the 50-record cap is reached", withRoutinesStore(async ({ store }) => {
    for (let i = 0; i < MAX_PERSISTED_ROUTINES; i++) {
      await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: futureIso((i + 1) * 60_000) },
        notificationTitle: `r-${i}`,
      });
    }
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: futureIso(1_000_000) },
        notificationTitle: "overflow",
      }),
    ).rejects.toThrow(/cap reached/);
  }));
});

describe("RoutinesStore v2 — invalid at", () => {
  it("rejects non-ISO at value", withRoutinesStore(async ({ store }) => {
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: "not-a-date" },
        notificationTitle: "bad",
      }),
    ).rejects.toThrow(/invalid schedule.at/);
  }));
});

describe("RoutinesStore v2 — non-cron repeat requires schedule.at", () => {
  const kinds = ["daily", "weekly", "monthly", "interval"] as const;
  for (const kind of kinds) {
    it(`rejects ${kind} repeat without schedule.at`, withRoutinesStore(async ({ store }) => {
      const repeat =
        kind === "interval"
          ? { kind: "interval" as const, intervalMs: 3_600_000 }
          : { kind };
      await expect(
        store.add({ ...TEST_OWNER,
          trigger: "schedule",
          execution: "notification-only",
          schedule: { repeat } as import("../../shared/routines-types.js").RoutineSchedule,
          notificationTitle: "test",
        }),
      ).rejects.toThrow(/schedule.at is required/);
    }));
  }
});

describe("RoutinesStore v2 — atomic write", () => {
  it("does not leave a .tmp file behind after successful add", withRoutinesStore(async ({ store, dir }) => {
    const path = join(dir, "routines.json");
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "ok",
    });
    const { existsSync } = await import("node:fs");
    expect(existsSync(`${path}.tmp`)).toBe(false);
  }));

  it.skipIf(platform() === "win32")(
    "sets file mode 0o600 on POSIX",
    withRoutinesStore(async ({ store, dir }) => {
      const path = join(dir, "routines.json");
      await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: futureIso() },
        notificationTitle: "ok",
      });
      const mode = statSync(path).mode & 0o777;
      expect(mode).toBe(0o600);
    }),
  );
});

describe("RoutinesStore v2 — dismiss / remove", () => {
  it("dismiss sets dismissedAt and hides from listActive", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "to-dismiss",
    });
    const ok = await store.dismiss(r.id);
    expect(ok).toBe(true);
    expect(store.listActive()).toHaveLength(0);
    expect(store.list()).toHaveLength(1);
  }));

  it("remove deletes from list entirely", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "to-remove",
    });
    await store.remove(r.id);
    expect(store.list()).toHaveLength(0);
  }));
});

describe("RoutinesStore v2 — markFired repeat advancement", () => {
  it("none: dismisses after first fire", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso(-1000), repeat: { kind: "none" } },
      notificationTitle: "one-shot",
    });
    const updated = await store.markFired(r.id);
    expect(updated?.dismissedAt).toBeTruthy();
  }));

  it("daily: advances at by 24h+", withRoutinesStore(async ({ store }) => {
    const pastIso = new Date(Date.now() - 1000).toISOString();
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: pastIso, repeat: { kind: "daily" } },
      notificationTitle: "daily",
    });
    const updated = await store.markFired(r.id);
    expect(updated?.dismissedAt).toBeUndefined();
    const newAt = new Date(updated!.schedule!.at!).getTime();
    expect(newAt).toBeGreaterThan(Date.now());
  }));

  it("monthly clamping: Jan 31 → Feb stays within Feb", withRoutinesStore(async ({ store }) => {
    // Use a past date: Jan 31, 2026
    const jan31 = new Date("2026-01-31T09:00:00Z");
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: jan31.toISOString(), repeat: { kind: "monthly" } },
      notificationTitle: "monthly",
    });
    const updated = await store.markFired(r.id);
    const nextAt = new Date(updated!.schedule!.at!);
    // nextAt should be in Feb or later (not overflowing into March)
    expect(nextAt.getMonth()).not.toBe(2); // not March (month index 2)
  }));

  it("interval: advances at by intervalMs", withRoutinesStore(async ({ store }) => {
    const pastIso = new Date(Date.now() - 1000).toISOString();
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: pastIso, repeat: { kind: "interval", intervalMs: 3_600_000 } },
      notificationTitle: "interval",
    });
    const updated = await store.markFired(r.id);
    const newAt = new Date(updated!.schedule!.at!).getTime();
    expect(newAt).toBeGreaterThan(Date.now());
  }));
});

describe("RoutinesStore v2 — schedule.at ISO normalization", () => {
  it("normalizes tz-offset at to UTC ISO string", withRoutinesStore(async ({ store }) => {
    const kstAt = "2026-05-09T09:00:00+09:00";
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: kstAt },
      notificationTitle: "normalized",
    });
    // stored at must be a valid ISO string parseable back to the same UTC moment
    const storedMs = new Date(r.schedule!.at!).getTime();
    const expectedMs = new Date(kstAt).getTime();
    expect(storedMs).toBe(expectedMs);
    // and must be in the canonical UTC "Z" form
    expect(r.schedule!.at).toMatch(/Z$/);
  }));
});

describe("RoutinesStore v2 — cron validation", () => {
  it("rejects invalid cron expression", withRoutinesStore(async ({ store }) => {
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { repeat: { kind: "cron", expression: "not a cron" } },
        notificationTitle: "bad-cron",
      }),
    ).rejects.toThrow(/invalid cron expression/);
  }));

  it("rejects cron expression exceeding MAX_CRON_EXPR_LENGTH", withRoutinesStore(async ({ store }) => {
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { repeat: { kind: "cron", expression: "0 9 * * 1".padEnd(MAX_CRON_EXPR_LENGTH + 1, " x") } },
        notificationTitle: "long-cron",
      }),
    ).rejects.toThrow(/too long/);
  }));

  it("accepts valid 5-field cron expression", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { repeat: { kind: "cron", expression: "0 9 * * 1-5" } },
      notificationTitle: "valid-cron",
    });
    expect(r.id).toBeTruthy();
  }));
});

describe("RoutinesStore v2 — execution validation", () => {
  it("rejects llm-session with empty prePrompt", withRoutinesStore(async ({ store }) => {
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "llm-session",
        schedule: { at: futureIso() },
        prePrompt: "   ",
      }),
    ).rejects.toThrow(/prePrompt/);
  }));

  it("rejects notification-only with empty notificationTitle", withRoutinesStore(async ({ store }) => {
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: futureIso() },
        notificationTitle: "  ",
      }),
    ).rejects.toThrow(/notificationTitle/);
  }));
});

describe("RoutinesStore v2 — LLM session sub-cap", () => {
  const llmInput = { ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "run a briefing" } as const;

  async function addRecurringRoutines(store: RoutinesStore, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await store.add({ ...llmInput, schedule: { at: futureIso(), repeat: { kind: "daily" } } });
    }
  }

  it("releases a paused one-shot's slot at its due time, before resume", withRoutinesStore(async ({ store }) => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      const at = futureIso();
      const oneShot = await store.add({ ...llmInput, schedule: { at } });
      await store.pause(oneShot.id, "user");
      await addRecurringRoutines(store, MAX_LLM_SESSION_ROUTINES - 1);
      const replacement = { ...llmInput, schedule: { at: futureIso(180_000) } };
      await expect(store.add(replacement)).rejects.toThrow(/LLM session routine cap/);

      vi.setSystemTime(Date.parse(at));
      await expect(store.add(replacement)).resolves.toBeDefined();
      expect(listRoutineOccurrences(store.list(), { from: start, to: Date.now() + 1, now: Date.now() }))
        .toContainEqual({ routineId: oneShot.id, at, status: "missed" });
      expect(store.list().find(({ id }) => id === oneShot.id)?.pausedAt).toBeDefined();
      const resumed = await store.resume(oneShot.id);
      expect(resumed?.missedAt).toBe(at);
      expect(resumed?.oneShotSlotConsumed).toBeUndefined();
      expect(resumed?.lastFiredAt).toBeUndefined();
      expect(await store.markFired(oneShot.id, [], { scheduled: true })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }));

  it("leaves existing routine records unchanged on admission and leaves the file unchanged on refusal", withRoutinesStore(async ({ store, dir }) => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      const at = futureIso();
      const llm = await store.add({ ...llmInput, schedule: { at } });
      const notification = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Reminder", schedule: { at } });
      const template = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "template-run", title: "Workflow", schedule: { at } }, mintHostDecisionProof("local-desktop"));
      for (const { id } of [llm, notification, template]) await store.pause(id, "user");
      await addRecurringRoutines(store, MAX_LLM_SESSION_ROUTINES - 1);

      vi.setSystemTime(Date.parse(at));
      const file = join(dir, "routines.json");
      const before = readFileSync(file, "utf8");
      const replacement = { ...llmInput, schedule: { at: futureIso() } };
      const added = await store.add(replacement);
      const admitted = readFileSync(file, "utf8");
      const oldRecords = JSON.parse(before).routines;
      expect(JSON.stringify(JSON.parse(admitted).routines.slice(0, oldRecords.length))).toBe(JSON.stringify(oldRecords));
      await expect(store.add(replacement)).rejects.toThrow(/LLM session routine cap/);
      expect(readFileSync(file, "utf8")).toBe(admitted);

      expect(await store.remove(added.id)).toBe(true);
      for (let i = store.list().length; i < MAX_PERSISTED_ROUTINES; i++) {
        await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Reminder", schedule: { at } });
      }
      const full = readFileSync(file, "utf8");
      await expect(store.add(replacement)).rejects.toThrow(/stored routine cap/);
      expect(readFileSync(file, "utf8")).toBe(full);
    } finally {
      vi.useRealTimers();
    }
  }));

  it.each(["failed", "missed"] as const)(
    "re-arms a %s one-shot only when a slot is available",
    (outcome) => withRoutinesStore(async ({ store, dir }) => {
      await addRecurringRoutines(store, MAX_LLM_SESSION_ROUTINES - 1);
      const oneShot = await store.add({ ...llmInput, schedule: { at: pastIso() } });
      if (outcome === "failed") {
        const fired = await store.markFired(oneShot.id, [], { scheduled: true });
        if (!fired?.lastFiredAt) throw new Error("Expected the due one-shot to fire");
        await store.recordRunOutcome(oneShot.id, fired.lastFiredAt, { ok: false, kind: "error", reason: "briefing failed" });
      } else {
        await store.pause(oneShot.id, "user");
        await expect(store.resume(oneShot.id)).resolves.toMatchObject({ missedAt: expect.any(String) });
      }
      const replacement = await store.add({ ...llmInput, schedule: { at: futureIso() } });
      const retained = store.list().find((routine) => routine.id === oneShot.id);
      expect(retained).toBeDefined();
      const patch = { title: "New briefing", schedule: { at: futureIso(3_600_000) } };
      await expect(store.edit(oneShot.id, patch)).rejects.toThrow(/LLM session routine cap/);
      expect(store.list().find((routine) => routine.id === oneShot.id)).toEqual(retained);
      const reloaded = new RoutinesStore(join(dir, "routines.json"));
      await reloaded.load();
      expect(reloaded.list().find((routine) => routine.id === oneShot.id)).toEqual(retained);

      expect(await store.remove(replacement.id)).toBe(true);
      const edited = await store.edit(oneShot.id, patch);
      expect(edited).toMatchObject(patch);
      expect(edited?.lastFiredAt).toBeUndefined();
      expect(edited?.oneShotSlotConsumed).toBeUndefined();
      expect(edited?.missedAt).toBeUndefined();
      expect(edited?.resumedAt).toBeUndefined();
      await expect(store.add({ ...llmInput, schedule: { at: futureIso() } })).rejects.toThrow(/LLM session routine cap/);
    })(),
  );

  it("allows editing a live routine without adding a slot at the cap", withRoutinesStore(async ({ store }) => {
    await addRecurringRoutines(store, MAX_LLM_SESSION_ROUTINES - 1);
    const live = await store.add({ ...llmInput, schedule: { at: futureIso() } });
    await expect(store.edit(live.id, { title: "Updated briefing" })).resolves.toMatchObject({ title: "Updated briefing" });
  }));

  it("allows rescheduling a live routine at the cap", withRoutinesStore(async ({ store }) => {
    await addRecurringRoutines(store, MAX_LLM_SESSION_ROUTINES - 1);
    const live = await store.add({ ...llmInput, schedule: { at: futureIso() } });
    const schedule = { at: futureIso(3_600_000) };
    await expect(store.edit(live.id, { schedule })).resolves.toMatchObject({ schedule });
  }));

  it.each(["shutdown", "paused recurring", "missing-plugins one-shot"] as const)(
    "counts a %s routine toward the cap",
    (kind) => withRoutinesStore(async ({ store }) => {
      await addRecurringRoutines(store, MAX_LLM_SESSION_ROUTINES - 1);
      if (kind === "shutdown") {
        await store.add({ ...llmInput, trigger: "shutdown" });
      } else if (kind === "paused recurring") {
        const recurring = await store.add({ ...llmInput, schedule: { at: futureIso(), repeat: { kind: "daily" } } });
        expect(await store.pause(recurring.id, "user")).toHaveProperty("pausedAt");
      } else {
        const oneShot = await store.add({ ...llmInput, schedule: { at: pastIso() } });
        const skipped = await store.markPluginsMissing(oneShot.id, ["briefing-plugin"], new Date().toISOString(), undefined, true);
        expect(skipped?.routine.lastSkippedReason).toBe("plugins-missing");
      }
      await expect(store.add({ ...llmInput, schedule: { at: futureIso() } })).rejects.toThrow(/LLM session routine cap/);
    })(),
  );

  it(`rejects LLM session routine after ${MAX_LLM_SESSION_ROUTINES} live recurring LLM routines`, withRoutinesStore(async ({ store }) => {
    for (let i = 0; i < MAX_LLM_SESSION_ROUTINES; i++) {
      await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "llm-session",
        schedule: { at: futureIso((i + 1) * 60_000), repeat: { kind: "daily" } },
        prePrompt: `routine ${i}`,
      });
    }
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "llm-session",
        schedule: { at: futureIso(1_000_000) },
        prePrompt: "overflow llm routine",
      }),
    ).rejects.toThrow(/LLM session routine cap/);
  }));

  it.each(["failed", "skipped", "missed", "succeeded"] as const)(
    "frees a slot after a one-shot is %s and retains its record",
    (outcome) => withRoutinesStore(async ({ store }) => {
      const input = {
        ...TEST_OWNER,
        trigger: "schedule",
        execution: "llm-session",
        prePrompt: "run a briefing",
      } as const;
      for (let i = 1; i < MAX_LLM_SESSION_ROUTINES; i++) {
        await store.add({ ...input, schedule: { at: futureIso(), repeat: { kind: "daily" } } });
      }
      const oneShot = await store.add({ ...input, schedule: { at: pastIso() } });
      await expect(store.add({ ...input, schedule: { at: futureIso() } })).rejects.toThrow(/LLM session routine cap/);

      if (outcome === "missed") {
        await store.pause(oneShot.id, "user");
        await store.resume(oneShot.id);
      } else {
        const fired = await store.markFired(oneShot.id, [], { scheduled: true });
        const firedAt = fired?.lastFiredAt;
        if (!firedAt) throw new Error("Expected the due one-shot to fire");
        if (outcome === "skipped") await store.markChatBusy(oneShot.id, firedAt, null);
        else await store.recordRunOutcome(oneShot.id, firedAt, outcome === "failed"
          ? { ok: false, kind: "error", reason: "briefing failed" }
          : { ok: true });
      }

      const retained = store.list().find((r) => r.id === oneShot.id);
      expect(retained).toBeDefined();
      const added = await store.add({ ...input, schedule: { at: futureIso() } });
      expect(store.list().find((r) => r.id === oneShot.id)).toEqual(retained);
      expect(store.list()).toHaveLength(MAX_LLM_SESSION_ROUTINES + 1);
      expect(store.listActive().map((r) => r.id)).toContain(added.id);
      expect(store.listActive().some((r) => r.id === oneShot.id)).toBe(outcome !== "succeeded");
    })(),
  );

  it("notification-only routines are not affected by LLM sub-cap", withRoutinesStore(async ({ store }) => {
    for (let i = 0; i < MAX_LLM_SESSION_ROUTINES; i++) {
      await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "llm-session",
        schedule: { at: futureIso((i + 1) * 60_000) },
        prePrompt: `routine ${i}`,
      });
    }
    // notification-only should still be allowed
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso(1_000_000) },
      notificationTitle: "notification after llm cap",
    });
    expect(r.id).toBeTruthy();
  }));
});

describe("RoutinesStore v2 — advanceInterval far-past (no loop)", () => {
  it("advances far-past interval schedule in arithmetic time (no while loop)", async () => {
    const { store, cleanup } = tempRoutinesStore();
    const farPastMs = Date.now() - 365 * 24 * 60 * 60 * 1000;
    const farPastIso = new Date(farPastMs).toISOString();
    try {
      const r = await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: farPastIso, repeat: { kind: "interval", intervalMs: 3_600_000 } },
        notificationTitle: "far-past-interval",
      });
      const start = performance.now();
      const updated = await store.markFired(r.id);
      const elapsed = performance.now() - start;
      // Should complete in well under 1 second (arithmetic skip, not iterative loop)
      expect(elapsed).toBeLessThan(1000);
      // newAt must be after the far-past timestamp we started with
      const newAt = new Date(updated!.schedule!.at!).getTime();
      expect(newAt).toBeGreaterThan(farPastMs);
    } finally {
      await cleanup();
    }
  });
});

describe("RoutinesStore v2 — advanceMonthly UTC correctness (DST-independence)", () => {
  it("monthly clamp is unaffected by host timezone (TZ=America/Los_Angeles)", withRoutinesStore(async ({ store }) => {
    await withTz("America/Los_Angeles", async () => {
      // Jan 31 in UTC — if advanceMonthly used local-time methods, LA timezone offset would shift the date and produce a different day.
      const jan31Utc = new Date("2026-01-31T12:00:00Z");
      const r = await store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: jan31Utc.toISOString(), repeat: { kind: "monthly" } },
        notificationTitle: "utc-monthly",
      });
      const updated = await store.markFired(r.id);
      const nextAt = new Date(updated!.schedule!.at!);
      // Must be after now
      expect(nextAt.getTime()).toBeGreaterThan(Date.now());
      // Day must be clamped to last day of month using UTC, not local time
      const year = nextAt.getUTCFullYear();
      const month = nextAt.getUTCMonth();
      const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      const actualDay = nextAt.getUTCDate();
      expect(actualDay).toBe(Math.min(31, lastDayOfMonth));
    });
  }));
});

describe("RoutinesStore v2 — advanceMonthly originalDay preservation (C-critic-2)", () => {
  it("multi-month advance preserves originalDay across all months (Jan 31 → 6 cycles)", withRoutinesStore(async ({ store }) => {
    // Simulate Jan 31 far in the past so markFired multi-skips through 6 months. Expected: originalDay=31 is clamped per-month (Feb→28/29, Apr→30, Jun→30)
    // but NEVER drifts below 28 after a Feb clamp (the pre-fix bug: 31→28→28→28...).

    // Use Jan 31, 2020 — far enough back that markFired will advance 6+ months.
    const jan31 = new Date("2020-01-31T09:00:00Z");
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: jan31.toISOString(), repeat: { kind: "monthly" } },
      notificationTitle: "monthly-31",
    });
    const updated = await store.markFired(r.id);
    const nextAt = new Date(updated!.schedule!.at!);

    // The next-fire date must be after now.
    expect(nextAt.getTime()).toBeGreaterThan(Date.now());

    // The day-of-month must be originalDay (31) clamped to the month's last day. It must NEVER be less than the last day of that month.
    const year = nextAt.getUTCFullYear();
    const month = nextAt.getUTCMonth(); // 0-based
    const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const actualDay = nextAt.getUTCDate();
    // actualDay should be min(31, lastDayOfMonth) — never < lastDayOfMonth when original=31
    expect(actualDay).toBe(Math.min(31, lastDayOfMonth));

    // Specifically: it must never be 28 when the month has 30+ days.
    if (lastDayOfMonth >= 30) {
      expect(actualDay).toBeGreaterThanOrEqual(30);
    }
  }));

  it("Feb 28 → Mar preserves day 28 (originalDay < lastDay)", withRoutinesStore(async ({ store }) => {
    const feb28 = new Date("2020-02-28T09:00:00Z");
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: feb28.toISOString(), repeat: { kind: "monthly" } },
      notificationTitle: "monthly-28",
    });
    const updated = await store.markFired(r.id);
    const nextAt = new Date(updated!.schedule!.at!);
    expect(nextAt.getTime()).toBeGreaterThan(Date.now());
    // Day should be 28 (originalDay), not clamped higher
    expect(nextAt.getUTCDate()).toBe(28);
  }));
});

describe("RoutinesStore v2 — source marker", () => {
  it("persists the source marker through add() and a reload from disk", withRoutinesStore(async ({ store, dir }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "llm-session",
      schedule: { at: futureIso(), repeat: { kind: "daily" } },
      prePrompt: "nightly rescan",
      source: "suggestion:local-indexer:nightly-rescan",
    });
    expect(r.source).toBe("suggestion:local-indexer:nightly-rescan");
    // Reload through a fresh store instance to prove on-disk round-trip.
    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    const found = reloaded.list().find((x) => x.id === r.id);
    expect(found?.source).toBe("suggestion:local-indexer:nightly-rescan");
  }));

  it("leaves source unset when omitted (manual creation)", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "manual",
    });
    expect(r.source).toBeUndefined();
  }));

  it("collapses an empty / whitespace-only source to unset", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "blank-source",
      source: "   ",
    });
    expect(r.source).toBeUndefined();
  }));

  it("rejects a source longer than the cap", withRoutinesStore(async ({ store }) => {
    await expect(
      store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: futureIso() },
        notificationTitle: "too-long",
        source: "x".repeat(MAX_ROUTINE_SOURCE_LENGTH + 1),
      }),
    ).rejects.toThrow(/source must be a string of at most/);
  }));

  it("drops an on-disk record whose source exceeds the cap (tamper rejection)", withRoutinesStore(async ({ dir }) => {
    const filePath = join(dir, "routines.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 2,
        routines: [
          {
            id: "tampered",
            trigger: "schedule",
            execution: "notification-only",
            createdAt: new Date().toISOString(),
            source: "y".repeat(MAX_ROUTINE_SOURCE_LENGTH + 1),
          },
        ],
      }),
    );
    const store = new RoutinesStore(filePath);
    await store.load();
    expect(store.list()).toHaveLength(0);
  }));
});

describe("RoutinesStore workspace scope revocation", () => {
  it.skipIf(process.platform === "win32")("captures the POSIX routine removal root before entering the store queue", withRoutinesStore(async ({ store, dir }) => {
    const first = join(dir, "first");
    const second = join(dir, "second");
    const alias = join(dir, "removed");
    for (const path of [first, second]) mkdirSync(path);
    symlinkSync(first, alias);
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "scope snapshot",
      scope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [first, second] },
    });
    const barrier = deferred<void>();
    const queued = withInProcessFileQueue(join(dir, "routines.json"), () => barrier.promise);
    const result = store.revokeWorkspaceRoot(alias);
    try {
      unlinkSync(alias);
      symlinkSync(second, alias);
    } finally {
      barrier.resolve();
      await queued;
    }

    await expect(result).resolves.toEqual({ routinesUpdated: 1, directoriesRemoved: 1 });
    expect(store.list()[0]?.scope?.directories).toEqual([second]);
  }));

  it("atomically removes a canonical root and descendants and persists the shrink", withRoutinesStore(async ({ store, dir }) => {
    const removedRoot = join(dir, "workspace");
    const segmentSibling = join(dir, "workspace-sibling");
    const unrelated = join(dir, "unrelated");
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "first",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [
          removedRoot,
          join(removedRoot, "child"),
          segmentSibling,
        ],
      },
    });
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "second",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [join(removedRoot, "nested", "child"), unrelated],
      },
    });

    await expect(store.revokeWorkspaceRoot(join(removedRoot, "."))).resolves.toEqual({
      routinesUpdated: 2,
      directoriesRemoved: 3,
    });

    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    const byTitle = new Map(
      reloaded.list().map((routine) => [routine.notificationTitle, routine]),
    );
    expect(byTitle.get("first")?.scope?.directories).toEqual([segmentSibling]);
    expect(byTitle.get("second")?.scope?.directories).toEqual([unrelated]);
  }));
  it("preserves routine directories owned by a separately registered child root", withRoutinesStore(async ({ store, dir }) => {
    const parentRoot = join(dir, "workspace");
    const preservedChild = join(parentRoot, "child");
    const parentOnly = join(parentRoot, "parent-only");
    const childDeep = join(preservedChild, "src");
    const childPrefixSibling = join(parentRoot, "child-old");
    const unrelated = join(dir, "unrelated");
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "nested",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [
          parentRoot,
          parentOnly,
          preservedChild,
          childDeep,
          childPrefixSibling,
          unrelated,
        ],
      },
    });

    await expect(store.revokeWorkspaceRoot(parentRoot, {
      preserveRoots: [preservedChild],
    })).resolves.toEqual({
      routinesUpdated: 1,
      directoriesRemoved: 3,
    });

    const reloaded = new RoutinesStore(join(dir, "routines.json"));
    await reloaded.load();
    expect(reloaded.list()[0]?.scope?.directories).toEqual([
      preservedChild,
      childDeep,
      unrelated,
    ]);
  }));

  it("counts, writing nothing, exactly the routines the revocation then narrows (removal preview)", withRoutinesStore(async ({ store, dir }) => {
    const parentRoot = join(dir, "workspace");
    const preservedChild = join(parentRoot, "child");
    const scoped = (notificationTitle: string, directories: string[]) => store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle,
      scope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories },
    });
    await scoped("parent", [join(parentRoot, "docs")]);
    await scoped("child only", [join(preservedChild, "src")]);
    await scoped("both", [parentRoot, preservedChild]);
    await scoped("elsewhere", [join(dir, "unrelated")]);
    const before = readFileSync(join(dir, "routines.json"), "utf8");

    const counted = await store.countRoutinesScopedToWorkspaceRoot(parentRoot, { preserveRoots: [preservedChild] });
    expect(readFileSync(join(dir, "routines.json"), "utf8")).toBe(before);

    const revoked = await store.revokeWorkspaceRoot(parentRoot, { preserveRoots: [preservedChild] });
    expect(counted).toBe(2);
    expect(revoked.routinesUpdated).toBe(counted);
  }));

  it("is a no-op when no routine scope is covered", withRoutinesStore(async ({ store, dir }) => {
    await store.add({ ...TEST_OWNER,
      trigger: "schedule",
      execution: "notification-only",
      schedule: { at: futureIso() },
      notificationTitle: "unrelated",
      scope: {
        pluginIds: { mode: "deny-all" },
        forcedPluginIds: [],
        directories: [join(dir, "workspace-sibling")],
      },
    });
    await expect(store.revokeWorkspaceRoot(join(dir, "workspace"))).resolves.toEqual({
      routinesUpdated: 0,
      directoriesRemoved: 0,
    });
  }));
});

describe("RoutinesStore v2 — corrupt routines.json recovery", () => {
  const deletion = { chatId: "092d865f-192a-48ae-8603-8a838c39d4dc", choice: "keep", scheduleIds: [] };
  for (const [label, damaged] of [
    ["syntax", "{ this is not json"],
    ["envelope", "null"],
    ["version", JSON.stringify({ version: 3, routines: [] })],
    ["routines", JSON.stringify({ version: 2, routines: {} })],
    ["delivery queue", JSON.stringify({ version: 2, routines: [], pendingChatDeliveries: [null] })],
    ["deletion queue", JSON.stringify({ version: 2, routines: [], pendingChatDeletions: null })],
    ["duplicate deletion", JSON.stringify({ version: 2, routines: [], pendingChatDeletions: [deletion, deletion] })],
    ["invalid deletion", JSON.stringify({ version: 2, routines: [], pendingChatDeletions: [
      { ...deletion, choice: "delete", deleteScheduleIds: ["unrelated"] },
    ] })],
  ] as const) {
    it(`blocks writes and deletion recovery on damaged ${label} without stopping startup`, withRoutinesStore(async ({ store, dir }) => {
      const file = join(dir, "routines.json");
      const add = () => store.add({ ...TEST_OWNER,
        trigger: "schedule",
        execution: "notification-only",
        schedule: { at: futureIso() },
        notificationTitle: "original",
      });
      const added = await add();
      const intact = readFileSync(file);
      writeFileSync(file, damaged);

      await expect(add()).rejects.toThrow();
      expect(store.listActive()).toEqual([]);
      await expect(store.load()).rejects.toThrow();
      await expect(store.recoverScheduleChatProvisioning()).resolves.toBeUndefined();
      const recover = vi.fn();
      await expect(store.recoverChatDeletions(recover, () => true)).rejects.toThrow();
      expect(recover).not.toHaveBeenCalled();
      expect(readFileSync(file, "utf8")).toBe(damaged);
      expect(readFileSync(`${file}.damaged.bak`, "utf8")).toBe(damaged);

      writeFileSync(file, intact);
      await store.load();
      expect(store.listActive().map((r) => r.id)).toEqual([added.id]);
    }));
  }
});

describe("persisted missing-plugin status validation", () => {
  it.each([
    { lastSkippedReason: "unknown" },
    { lastSkippedMinuteUTC: 123 },
    { needsAttention: true },
    { needsAttention: { missingPluginIds: [] } },
    { needsAttention: { missingPluginIds: [42] } },
  ])("drops malformed status %j while preserving a neighbouring routine", async (patch) => {
    const { store, dir, cleanup } = tempRoutinesStore();
    try {
      const good = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Good", schedule: { at: futureIso() } });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(join(dir, "routines.json"), JSON.stringify({ version: 2, routines: [good, { ...good, id: "bad", ...patch }] }));
      await store.load();
      expect(store.list().map((routine) => routine.id)).toEqual([good.id]);
    } finally { await cleanup(); }
  });

  it("holds back a stored missing-plugin id the contract rejects instead of dropping the routine", withRoutinesStore(async ({ store, dir }) => {
    const good = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Good", schedule: { at: futureIso() } });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "routines.json"), JSON.stringify({
      version: 2,
      routines: [good, { ...good, id: "bad", needsAttention: { missingPluginIds: ["../private"] } }],
    }));
    await store.load();
    expect(store.listActive().map((routine) => routine.id)).toEqual([good.id]);
    expect(store.listInvalid()).toEqual([{
      id: "bad",
      field: "needsAttention.missingPluginIds",
      value: "../private",
      reason: "invalid-plugin-id",
    }]);
  }));
});

describe("RoutinesStore v2 — run failure persistence", () => {
  const dailyInput = {
    ...TEST_OWNER,
    trigger: "schedule" as const,
    execution: "llm-session" as const,
    schedule: { at: futureIso(), repeat: { kind: "daily" as const } },
    prePrompt: "daily briefing",
    title: "Daily",
  };

  it("persists a failure for the fire and a fresh store reads it back", withRoutinesStore(async ({ store, dir }) => {
    const r = await store.add(dailyInput);
    const fired = await store.markFired(r.id);
    const firedAt = fired!.lastFiredAt!;

    const failed = await store.recordRunOutcome(r.id, firedAt, { ok: false, kind: "error", reason: "provider down" });
    expect(failed?.lastFailure).toMatchObject({ kind: "error", firedAt, reason: "provider down" });
    expect(failed?.lastFailure?.acknowledgedAt).toBeUndefined();

    const reopened = new RoutinesStore(join(dir, "routines.json"));
    await reopened.load();
    expect(reopened.list()[0].lastFailure).toMatchObject({ kind: "error", firedAt, reason: "provider down" });
  }));

  it("clears the failure on the next successful run", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const first = await store.markFired(r.id);
    await store.recordRunOutcome(r.id, first!.lastFiredAt!, { ok: false, kind: "error", reason: "boom" });
    const second = await store.markFired(r.id);
    expect(store.list()[0].lastFailure).toMatchObject({ reason: "boom" });

    await store.recordRunOutcome(r.id, second!.lastFiredAt!, { ok: true });
    expect(store.list()[0].lastFailure).toBeUndefined();
  }));

  it("bounds the stored reason", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const fired = await store.markFired(r.id);
    await store.recordRunOutcome(r.id, fired!.lastFiredAt!, { ok: false, kind: "error", reason: "x".repeat(MAX_ROUTINE_FAILURE_REASON_LENGTH + 50) });
    const bounded = store.list()[0].lastFailure;
    expect(bounded?.kind === "error" && bounded.reason).toHaveLength(MAX_ROUTINE_FAILURE_REASON_LENGTH);
  }));

  it("acknowledging that fire's result marks the failure seen; acknowledging an older fire does not", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const fired = await store.markFired(r.id);
    const firedAt = fired!.lastFiredAt!;
    await store.recordRunOutcome(r.id, firedAt, { ok: false, kind: "error", reason: "boom" });

    await store.acknowledgeResult(r.id, "2000-01-01T00:00:00.000Z");
    expect(store.list()[0].lastFailure?.acknowledgedAt).toBeUndefined();

    const acked = await store.acknowledgeResult(r.id, firedAt);
    expect(acked?.lastResultAcknowledgedAt).toBe(firedAt);
    expect(acked?.lastFailure?.acknowledgedAt).toEqual(expect.any(String));
    expect(acked?.lastFailure).toMatchObject({ reason: "boom" });
  }));

  it("keeps a failed one-shot visible without making it due again", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, ...dailyInput, schedule: { at: futureIso(-1000) } });
    const fired = await store.markFired(r.id, [], { scheduled: true });
    expect(store.listActive()).toHaveLength(0);

    await store.recordRunOutcome(r.id, fired!.lastFiredAt!, { ok: false, kind: "error", reason: "boom" });
    const active = store.listActive();
    expect(active).toHaveLength(1);
    expect(active[0].lastFiredAt).toBe(fired!.lastFiredAt);
  }));

  it("returns null for an unknown routine", withRoutinesStore(async ({ store }) => {
    expect(await store.recordRunOutcome("missing", "2026-11-04T00:00:00.000Z", { ok: true })).toBeNull();
    expect(await store.acknowledgeResult("missing", "2026-11-04T00:00:00.000Z")).toBeNull();
  }));

  it("keeps a routine whose stored failure is unreadable and drops only that field", withRoutinesStore(async ({ dir }) => {
    writeFileSync(join(dir, "routines.json"), JSON.stringify({
      version: 2,
      routines: [{
        id: "bad-failure",
        trigger: "schedule",
        execution: "llm-session",
        createdAt: "2026-11-04T00:00:00.000Z",
        lastFailure: { kind: "error", firedAt: "2026-11-04T00:00:00.000Z", at: "2026-11-04T00:00:01.000Z", reason: 42 },
      }],
    }));
    const reopened = new RoutinesStore(join(dir, "routines.json"));
    await reopened.load();
    expect(reopened.list().map((r) => r.id)).toEqual(["bad-failure"]);
    expect(reopened.list()[0].lastFailure).toBeUndefined();
  }));

  it("ignores a stale outcome from an overlapping older run", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const t1 = (await store.markFired(r.id))!.lastFiredAt!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const t2 = (await store.markFired(r.id))!.lastFiredAt!;
    expect(t2).not.toBe(t1);

    // T2 fails, then the older T1 run succeeds: the newer failure stays.
    await store.recordRunOutcome(r.id, t2, { ok: false, kind: "error", reason: "t2 failed" });
    await store.recordRunOutcome(r.id, t1, { ok: true });
    expect(store.list()[0].lastFailure).toMatchObject({ firedAt: t2, reason: "t2 failed" });

    // The older T1 run fails while T2 is current: it does not overwrite T2's state.
    await store.recordRunOutcome(r.id, t2, { ok: true });
    await store.recordRunOutcome(r.id, t1, { ok: false, kind: "error", reason: "t1 failed" });
    expect(store.list()[0].lastFailure).toBeUndefined();
  }));

  it("does not acknowledge an older fire's result over the current one", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const t1 = (await store.markFired(r.id))!.lastFiredAt!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const t2 = (await store.markFired(r.id))!.lastFiredAt!;
    await store.acknowledgeResult(r.id, t1);
    expect(store.list()[0].lastResultAcknowledgedAt).toBeUndefined();
    await store.acknowledgeResult(r.id, t2);
    expect(store.list()[0].lastResultAcknowledgedAt).toBe(t2);
  }));

  it("masks secrets and redacts the home path before bounding the stored reason", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const firedAt = (await store.markFired(r.id))!.lastFiredAt!;
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const home = homedir();
    await store.recordRunOutcome(r.id, firedAt, { ok: false, kind: "error", reason: `auth ${secret} at ${join(home, "secret-dir", "x.txt")}` });
    const stored = JSON.stringify(store.list()[0].lastFailure);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(home);
    expect(stored).toContain("secret-dir");
  }));

  it("acknowledges the failure the user saw while a newer run is in flight, and refuses it once a newer failure replaced it", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const t0 = (await store.markFired(r.id))!.lastFiredAt!;
    await store.recordRunOutcome(r.id, t0, { ok: false, kind: "error", reason: "t0 failed" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // T1 is in flight: lastFiredAt moved on, the T0 failure is still the stored one, and acknowledging it clears it.
    const t1 = (await store.markFired(r.id))!.lastFiredAt!;
    expect(store.list()[0].lastFailure).toMatchObject({ firedAt: t0 });
    expect(await store.acknowledgeFailure(r.id, t0)).toBe("acknowledged");
    expect(store.list()[0].lastFailure).toBeUndefined();
    // T1 then fails: a second acknowledgement of T0 is stale and leaves the T1 failure in place.
    await store.recordRunOutcome(r.id, t1, { ok: false, kind: "error", reason: "t1 failed" });
    expect(await store.acknowledgeFailure(r.id, t0)).toBe("stale");
    expect(store.list()[0].lastFailure).toMatchObject({ firedAt: t1, reason: "t1 failed" });
    expect(await store.acknowledgeFailure("missing", t1)).toBe("not-found");
  }));

  it("signals a change for a recorded outcome and an acknowledged failure, not for a stale one", withRoutinesStore(async ({ store }) => {
    const r = await store.add(dailyInput);
    const firedAt = (await store.markFired(r.id))!.lastFiredAt!;
    let changes = 0;
    const off = store.changed.subscribe(() => { changes += 1; });
    await store.recordRunOutcome(r.id, firedAt, { ok: false, kind: "error", reason: "boom" });
    expect(changes).toBe(1);
    await store.acknowledgeFailure(r.id, "2026-01-01T00:00:00.000Z");
    expect(changes).toBe(1);
    await store.acknowledgeFailure(r.id, firedAt);
    expect(changes).toBe(2);
    off();
  }));

  it("records a shutdown timeout as its own kind and does not re-enable the shutdown routine", withRoutinesStore(async ({ store }) => {
    const r = await store.add({ ...TEST_OWNER, trigger: "shutdown", execution: "llm-session", prePrompt: "wrap up", title: "Quit" });
    const firedAt = (await store.markFired(r.id))!.lastFiredAt!;
    expect(store.listActive()).toHaveLength(0);
    await store.recordRunOutcome(r.id, firedAt, { ok: false, kind: "shutdown-timeout" });
    expect(store.listActive()).toHaveLength(0);
    expect(store.list()[0].lastFailure).toMatchObject({ kind: "shutdown-timeout", firedAt });
  }));
});


describe("routine run metrics", () => {
  it("persists each fire and its partial failure usage across reload, including overlapping older fires", withRoutinesStore(async ({ store, dir }) => {
    const filePath = join(dir, "routines.json");
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at: futureIso(), repeat: { kind: "daily" } } });
    const first = new Date(Date.now() - 3_600_000).toISOString();
    const second = new Date().toISOString();
    await store.update(item.id, { lastFiredAt: second });
    const metrics = { startedAt: first, durationMs: 192000, tokens: { input: 4000, output: 100, total: 4100 } };
    await store.recordRunOutcome(item.id, second, { ok: true }, { ...metrics, startedAt: second }, "chat", "chat");
    await store.recordRunOutcome(item.id, first, { ok: false, kind: "error", reason: "failed after spend" }, metrics, "chat", "chat");
    metrics.tokens.input = 1;
    const reloaded = new RoutinesStore(filePath);
    await reloaded.load();
    expect(reloaded.list()[0]!.runs).toEqual([
      { routineId: item.id, firedAt: first, status: "failed", reason: "failed after spend", sessionId: "chat", owningChatId: "chat", metrics: { startedAt: first, durationMs: 192000, tokens: { input: 4000, output: 100, total: 4100 } } },
      { routineId: item.id, firedAt: second, status: "done", sessionId: "chat", owningChatId: "chat", metrics: { startedAt: second, durationMs: 192000, tokens: { input: 4000, output: 100, total: 4100 } } },
    ]);
    expect(reloaded.list()[0]!.lastFailure).toBeUndefined();
    reloaded.list()[0]!.runs![0]!.metrics!.tokens!.input = 2;
    expect(reloaded.list()[0]!.runs![0]!.metrics!.tokens!.input).toBe(4000);
  }));

  it("loads older fires without fabricating metrics", withRoutinesStore(async ({ store, dir }) => {
    const filePath = join(dir, "routines.json");
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "n", schedule: { at: futureIso() } });
    await store.markFired(item.id);
    const reloaded = new RoutinesStore(filePath);
    await reloaded.load();
    expect(reloaded.list()[0]!.runs).toBeUndefined();
  }));

  it("rejects invalid metrics rather than persisting silent defaults", withRoutinesStore(async ({ store }) => {
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "n", schedule: { at: futureIso() } });
    await expect(store.recordRunOutcome(item.id, "2026-11-05T00:00:00.000Z", { ok: true }, { startedAt: "invalid", durationMs: -1 })).rejects.toThrow("Invalid routine run outcome");
  }));
});


describe("routine metrics retention", () => {
  it("prunes history older than 35 days on append and retains the exact age boundary", withRoutinesStore(async ({ store, dir }) => {
    const now = new Date("2026-11-05T12:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    try {
      const cutoff = new Date(now.getTime() - 35 * 86_400_000).toISOString();
      const expired = new Date(Date.parse(cutoff) - 1).toISOString();
      const current = now.toISOString();
      const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at: futureIso(), repeat: { kind: "daily" } } });
      const filePath = join(dir, "routines.json");
      const stored = JSON.parse(readFileSync(filePath, "utf8"));
      stored.routines[0].runs = [expired, cutoff].map((firedAt) => ({ routineId: item.id, firedAt, status: "done" }));
      writeFileSync(filePath, JSON.stringify(stored));
      const reloaded = new RoutinesStore(filePath);
      await reloaded.load();
      expect(reloaded.list()[0]!.runs).toHaveLength(2);
      await reloaded.recordRunOutcome(item.id, current, { ok: true }, { startedAt: current, durationMs: 1 });
      expect(reloaded.list()[0]!.runs!.map((run) => run.firedAt)).toEqual([cutoff, current]);
    } finally { clock.mockRestore(); }
  }));

  it("keeps at most the 500 newest fires when appending to unbounded history", withRoutinesStore(async ({ store, dir }) => {
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "p", schedule: { at: futureIso(), repeat: { kind: "daily" } } });
    const current = Date.now();
    const history = Array.from({ length: 600 }, (_, index) => ({ routineId: item.id, firedAt: new Date(current - (600 - index) * 60_000).toISOString(), status: "done" }));
    const filePath = join(dir, "routines.json");
    const stored = JSON.parse(readFileSync(filePath, "utf8"));
    stored.routines[0].runs = history.toReversed();
    writeFileSync(filePath, JSON.stringify(stored));
    const reloaded = new RoutinesStore(filePath);
    await reloaded.load();
    expect(reloaded.list()[0]!.runs).toHaveLength(600);
    const firedAt = new Date(current).toISOString();
    await reloaded.recordRunOutcome(item.id, firedAt, { ok: true }, { startedAt: firedAt, durationMs: 1 });
    const runs = reloaded.list()[0]!.runs!;
    expect(runs).toHaveLength(500);
    expect(runs[0]!.firedAt).toBe(history[101]!.firedAt);
    expect(runs.at(-1)!.firedAt).toBe(firedAt);
    const reopened = new RoutinesStore(filePath);
    await reopened.load();
    expect(reopened.list()[0]!.runs).toEqual(runs);
  }));

  it("records notification timing without changing its attention or dismissal", withRoutinesStore(async ({ store }) => {
    const item = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "n", schedule: { at: futureIso() } });
    const fired = await store.markFired(item.id);
    await store.recordNotificationRunMetrics(item.id, fired!.lastFiredAt!, { startedAt: fired!.lastFiredAt!, durationMs: 12 });
    const recorded = store.list()[0]!;
    expect(recorded.lastFailure).toBeUndefined();
    expect(recorded.dismissedAt).toBe(fired!.dismissedAt);
    expect(recorded.runs![0]).toMatchObject({ status: "done", metrics: { durationMs: 12 } });
  }));
});

describe("schedule run history", () => {
  it("reloads legacy outcomes and retains new skip and failure reasons", withRoutinesStore(async ({ store, dir }) => {
    const routine = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check status",
      schedule: { at: futureIso(), repeat: { kind: "daily" } } });
    const anchor = Date.now() - 3_600_000;
    const fireAt = (offset: number) => new Date(anchor + offset).toISOString();
    const [done, failed, skipped, failedWithReason] = [fireAt(0), fireAt(1), fireAt(2), fireAt(3)] as const;
    const file = join(dir, "routines.json");
    writeFileSync(file, JSON.stringify({ version: 2, routines: [{ ...routine, lastFiredAt: skipped, runs: [
      { routineId: routine.id, firedAt: done, status: "done" },
      { routineId: routine.id, firedAt: failed, status: "failed" },
    ] }] }));
    await store.load();
    await store.markChatBusy(routine.id, skipped, null);
    await store.recordRunOutcome(routine.id, failedWithReason, { ok: false, kind: "error", reason: "Service unavailable" });
    await store.load();
    expect(store.list()[0]?.runs).toEqual([
      { routineId: routine.id, firedAt: done, status: "done" },
      { routineId: routine.id, firedAt: failed, status: "failed" },
      { routineId: routine.id, firedAt: skipped, status: "skipped", reason: { code: "chat-busy" }, owningChatId: null },
      { routineId: routine.id, firedAt: failedWithReason, status: "failed", reason: "Service unavailable", owningChatId: null },
    ]);
  }));

  it("keeps valid rows and the routine after rejecting an unknown run status", withRoutinesStore(async ({ store, dir }) => {
    const good = await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Valid routine", schedule: { at: futureIso() } });
    const id = "unknown-run-status";
    const before = { routineId: id, firedAt: "2026-11-04T09:00:00.000Z", status: "done" };
    const after = { routineId: id, firedAt: "2026-11-06T09:00:00.000Z", status: "failed" };
    writeFileSync(join(dir, "routines.json"), JSON.stringify({ version: 2, routines: [good, {
      ...good, id, runs: [before, { ...before, status: "unrecognized" }, after],
    }] }));
    await store.load();
    expect(store.list().find((routine) => routine.id === id)?.runs).toEqual([before, after]);
    await store.add({ ...TEST_OWNER, trigger: "schedule", execution: "notification-only", notificationTitle: "Another routine", schedule: { at: futureIso() } });
    await store.load();
    expect(store.list().find((routine) => routine.id === id)?.runs).toEqual([before, after]);
  }));
});
