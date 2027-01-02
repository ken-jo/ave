import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deferred } from "../../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { futureIso, TEST_OWNER } from "../../../main/__tests__/routines-fixture.js";
import { withRoutinesStore } from "../../../main/__tests__/support/routines-store.js";
import { RoutinesScheduler } from "../../../main/routines-scheduler.js";
import { RoutinesStore } from "../../../main/routines-store.js";
import { scheduleRunKey } from "../../../shared/routines-types.js";
import type { IpcDeps } from "../../types.js";

withSourceHostResources();

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ROUTINES } from "../../../shared/ipc-channels.js";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { SUGGESTIONS_SESSION_ID } from "../../../shared/suggestions-session.js";
import type { SessionMetadataRead } from "../../../memory/session-metadata-read.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
}));

const endSessionScopedPermissions = vi.fn();
vi.mock("../../../permissions/session-scope-end.js", () => ({ endSessionScopedPermissions }));

// Project authorization is proven in its own suite; here it maps a requested spelling to the stored root, or refuses it.
const projectAuth = vi.hoisted(() => ({ storedByRequest: new Map<string, string>(), refused: new Set<string>() }));
vi.mock("../../../main/project-root-authorization.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../main/project-root-authorization.js")>()),
  resolveAuthorizedWorkspaceProject: (requested: string) => projectAuth.refused.has(requested)
    ? { authorized: false, project: null }
    : { authorized: true, project: { projectRoot: projectAuth.storedByRequest.get(requested) ?? requested, projectName: "a" } },
}));

vi.mock("../../../lib/logger.js", () => ({
  createLogger: vi.fn(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() })),
}));

function makeDeps(
  sessions: Array<{ id: string; modifiedAt?: Date; sessionKind?: string; routineId?: string; routineTitle?: string; routineFiredAt?: string; title?: string; preview: string }>,
  lastRoutineSessionId?: string,
) {
  const list = vi.fn((_filter?: { projectRoot?: string }) => [
    {
      id: "routine-a",
      trigger: "schedule",
      execution: "llm-session",
      title: "Routine A",
      lastFiredAt: "2026-05-16T12:00:00.000Z",
      lastResultAcknowledgedAt: "2026-05-15T12:00:00.000Z",
      ...(lastRoutineSessionId ? { lastRoutineSessionId } : {}),
    },
  ]);
  return {
    routinesStore: {
      list,
      listActive: vi.fn(() => []),
      listScheduleDisplay: vi.fn(async (filter?: { projectRoot?: string }, options?: { includeDismissed: boolean }) => ({
        routines: options?.includeDismissed ? list(filter) : [],
        invalid: [{ id: "legacy", field: "scope.forcedPluginIds", value: "a_b", reason: "invalid-plugin-id" }],
      })),
      update: vi.fn(),
      acknowledgeResult: vi.fn(async (id: string) => (id === "routine-a" ? { id } : null)),
      acknowledgeFailure: vi.fn(async (id: string, firedAt: string) =>
        id !== "routine-a" ? "not-found" : firedAt === "2026-05-16T12:00:00.000Z" ? "acknowledged" : "stale"),
      dismiss: vi.fn(),
      remove: vi.fn(),
      add: vi.fn(),
    },
    routinesScheduler: null,
    sessionTasksStore: null,
    conversationLoop: { getSessionId: vi.fn(() => "main-session") },
    memoryManager: {
      sessions: {
        listSessionsByRoutine: vi.fn(() => sessions.map((session) => ({
          modifiedAt: new Date("2026-05-16T12:00:00.000Z"),
          sessionKind: "routine",
          title: "",
          ...session,
        }))),
        readSessionMetadataStrict: vi.fn((_id: string): SessionMetadataRead<{ projectRoot?: string; noTranscript?: true }> => storedMetadata({})),
        hasSessionTranscript: vi.fn((_id: string) => true),
        deleteSession: vi.fn(async () => undefined),
        touchSessionTranscript: vi.fn(),
      },
    },
    getMainWindow: vi.fn(() => null),
  };
}

async function setup(
  sessions: Array<{ id: string; modifiedAt?: Date; sessionKind?: string; routineId?: string; routineTitle?: string; routineFiredAt?: string; title?: string; preview: string }>,
  lastRoutineSessionId?: string,
) {
  handlers.clear();
  const { registerRoutineHandlers } = await import("../routines.js");
  const deps = makeDeps(sessions, lastRoutineSessionId);
  registerRoutineHandlers(deps as any);
  return deps;
}

async function invoke(channel: string, ...args: unknown[]) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for ${channel}`);
  return await fn(hostFrameEvent(), ...args);
}

describe("routine list", () => {
  it("returns the active routines with the held-back invalid ones", async () => {
    await setup([]);
    await expect(invoke(ROUTINES.list)).resolves.toEqual({
      routines: [],
      invalid: [{ id: "legacy", field: "scope.forcedPluginIds", value: "a_b", reason: "invalid-plugin-id" }],
    });
  });
});

describe("routine pending results", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("omits results removed during Suggestions creation before looking up their previews", async () => {
    const deps = await setup([], "exact-session");
    const touch = deferred<boolean>();
    const sessions = deps.memoryManager.sessions;
    sessions.touchSessionTranscript.mockReturnValueOnce(touch.promise);
    const results = invoke(ROUTINES.pendingResults);
    await vi.waitFor(() => expect(sessions.touchSessionTranscript).toHaveBeenCalledOnce());
    deps.routinesStore.list.mockReturnValue([]);
    touch.resolve(false);
    expect(await results).toEqual([]);
    expect(sessions.listSessionsByRoutine).not.toHaveBeenCalled();
  });

  it("attaches only the stored exact routine session id", async () => {
    const deps = await setup([
      { id: "latest-wrong", routineFiredAt: "2026-05-16T13:00:00.000Z", preview: "wrong preview" },
      { id: "exact-session", routineFiredAt: "2026-05-16T12:00:00.000Z", preview: "exact preview" },
    ], "exact-session");

    const results = await invoke(ROUTINES.pendingResults);

    expect(results).toEqual([
      expect.objectContaining({
        id: "routine-a",
        routineSessionId: "exact-session",
        summary: "exact preview",
      }),
    ]);
    expect(deps.memoryManager.sessions.touchSessionTranscript)
      .toHaveBeenCalledWith(SUGGESTIONS_SESSION_ID, { bump: false });
  });

  it("does not fall back to the latest routine session when the stored id is missing", async () => {
    await setup([
      { id: "latest-wrong", routineFiredAt: "2026-05-16T13:00:00.000Z", preview: "wrong preview" },
    ]);

    const results = await invoke(ROUTINES.pendingResults);

    expect(results).toEqual([
      expect.not.objectContaining({
        routineSessionId: "latest-wrong",
      }),
    ]);
    expect(results[0]).not.toHaveProperty("routineSessionId");
    expect(results[0]).toHaveProperty("summary", "");
  });

  it("does not fall back to a firedAt match when the stored id points elsewhere", async () => {
    await setup([
      { id: "fired-at-match", routineFiredAt: "2026-05-16T12:00:00.000Z", preview: "fired-at preview" },
    ], "missing-session");

    const results = await invoke(ROUTINES.pendingResults);

    expect(results[0]).not.toHaveProperty("routineSessionId");
    expect(results[0]).toHaveProperty("summary", "");
  });

  it("without the chat handlers (headless), deletes every run session directly and waits for it before reporting removal", async () => {
    const deps = await setup([
      { id: "routine-session-1", preview: "first" },
      { id: "routine-session-2", preview: "second" },
    ]);
    deps.routinesStore.remove.mockResolvedValue(true);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    deps.memoryManager.sessions.deleteSession.mockImplementation(async () => {
      await deleteGate;
    });
    let settled = false;
    const removing = invoke(ROUTINES.remove, "routine-a").then((result) => {
      settled = true;
      return result;
    });
    await vi.waitFor(() => {
      expect(deps.memoryManager.sessions.deleteSession).toHaveBeenCalledTimes(1);
    });
    expect(settled).toBe(false);

    releaseDelete();

    await expect(removing).resolves.toEqual({ ok: true });
    expect(deps.memoryManager.sessions.deleteSession.mock.calls).toEqual([
      ["routine-session-1"],
      ["routine-session-2"],
    ]);
    // Each deleted conversation's "This session" grants end with it (owner 2026-10-25).
    expect(endSessionScopedPermissions.mock.calls.map(([sessionId]) => sessionId)).toEqual(["routine-session-1", "routine-session-2"]);
  });
});

it("reports a manual missing-plugin skip without pretending the routine was not found", async () => {
  handlers.clear();
  const { registerRoutineHandlers } = await import("../routines.js");
  const deps = { ...makeDeps([]), routinesScheduler: { dispatchNow: vi.fn(async () => "plugins-missing") } };
  registerRoutineHandlers(deps as unknown as Parameters<typeof registerRoutineHandlers>[0]);
  expect(await invoke(ROUTINES.triggerNow, "routine-a")).toEqual({ ok: false, error: "plugins-missing" });
});

describe("routine result acknowledgement", () => {
  it("acknowledges through the store method that also marks that fire's failure seen", async () => {
    const deps = await setup([]);
    expect(await invoke(ROUTINES.acknowledgeResult, "routine-a", "2026-05-16T12:00:00.000Z")).toEqual({ ok: true });
    expect(deps.routinesStore.acknowledgeResult).toHaveBeenCalledWith("routine-a", "2026-05-16T12:00:00.000Z");
    expect(deps.routinesStore.update).not.toHaveBeenCalled();
  });

  it("reports an unknown routine", async () => {
    await setup([]);
    expect(await invoke(ROUTINES.acknowledgeResult, "missing", "2026-05-16T12:00:00.000Z")).toEqual({ ok: false, error: "routine-not-found" });
  });
});

describe("routine failure acknowledgement", () => {
  it("acknowledges the failure of that fire, and reports a stale one and an unknown routine explicitly", async () => {
    const deps = await setup([]);
    expect(await invoke(ROUTINES.acknowledgeFailure, "routine-a", "2026-05-16T12:00:00.000Z")).toEqual({ ok: true });
    expect(deps.routinesStore.acknowledgeFailure).toHaveBeenCalledWith("routine-a", "2026-05-16T12:00:00.000Z");
    expect(await invoke(ROUTINES.acknowledgeFailure, "routine-a", "2026-05-15T12:00:00.000Z")).toEqual({ ok: false, error: "routine-failure-stale" });
    expect(await invoke(ROUTINES.acknowledgeFailure, "missing", "2026-05-16T12:00:00.000Z")).toEqual({ ok: false, error: "routine-not-found" });
    expect(await invoke(ROUTINES.acknowledgeFailure, "routine-a", 7)).toEqual({ ok: false, error: "invalid-input" });
  });
});

describe("schedule panel IPC", () => {
  it("passes the project filter to the list and forces createdBy=user on add", async () => {
    const deps = await setup([]);
    await invoke(ROUTINES.list, { projectRoot: "/p/a" });
    expect(deps.routinesStore.listScheduleDisplay).toHaveBeenCalledWith({ projectRoot: "/p/a" });
    deps.routinesStore.add.mockResolvedValueOnce({ id: "new" });
    await invoke(ROUTINES.add, { trigger: "schedule", execution: "notification-only", notificationTitle: "n", projectRoot: "/p/a", createdBy: "agent" });
    expect(deps.routinesStore.add).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: "/p/a", createdBy: "user" }));
  });

  it("stores a new item under the stored spelling of its authorized project root", async () => {
    const deps = await setup([]);
    projectAuth.storedByRequest.set("/P/A", "/p/a");
    try {
      deps.routinesStore.add.mockResolvedValueOnce({ id: "new" });
      expect(await invoke(ROUTINES.add, { trigger: "schedule", execution: "notification-only", notificationTitle: "n", projectRoot: "/P/A" }))
        .toEqual({ ok: true, routine: { id: "new" } });
      expect(deps.routinesStore.add).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: "/p/a" }));
    } finally { projectAuth.storedByRequest.clear(); }
  });

  it("refuses an add whose project root is not authorized", async () => {
    const deps = await setup([]);
    projectAuth.refused.add("/p/elsewhere");
    try {
      expect(await invoke(ROUTINES.add, { trigger: "schedule", execution: "notification-only", notificationTitle: "n", projectRoot: "/p/elsewhere" }))
        .toEqual({ ok: false, error: "invalid-input" });
      expect(deps.routinesStore.add).not.toHaveBeenCalled();
    } finally { projectAuth.refused.clear(); }
  });

  it("refuses an add whose trigger, execution, scope or source is not an allowed value", async () => {
    const deps = await setup([]);
    const base = { trigger: "schedule", execution: "notification-only", notificationTitle: "n", projectRoot: "/p/a" };
    for (const bad of [
      { trigger: "hourly" },
      { execution: "webhook" },
      { scope: { pluginIds: { mode: "everything" }, forcedPluginIds: [], directories: [] } },
      { scope: { pluginIds: { mode: "allow", ids: "mail" }, forcedPluginIds: [], directories: [] } },
      { scope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [7] } },
      { source: "suggestion:mail:daily-digest" },
      { source: "agent-plugin:writer" },
      { source: 42 },
    ]) {
      expect(await invoke(ROUTINES.add, { ...base, ...bad })).toEqual({ ok: false, error: "invalid-input" });
    }
    expect(deps.routinesStore.add).not.toHaveBeenCalled();
    deps.routinesStore.add.mockResolvedValue({ id: "new" });
    for (const source of ["agent-plugin:writer-plugin:daily", "extension:@acme/notes:weekly"]) {
      expect(await invoke(ROUTINES.add, { ...base, source })).toEqual({ ok: true, routine: { id: "new" } });
    }
  });

  it("edits, pauses and resumes through the store, reporting unknown items", async () => {
    const deps = await setup([]);
    const store = deps.routinesStore as typeof deps.routinesStore & Record<string, ReturnType<typeof vi.fn>>;
    store.edit = vi.fn(async (id: string) => (id === "routine-a" ? { id } : null));
    store.pause = vi.fn(async (id: string) => (id === "routine-a" ? { id } : null));
    store.resume = vi.fn(async (id: string) => (id === "routine-a" ? { id } : null));
    expect(await invoke(ROUTINES.update, "routine-a", { title: "t" })).toEqual({ ok: true, routine: { id: "routine-a" } });
    expect(store.edit).toHaveBeenCalledWith("routine-a", { title: "t" });
    expect(await invoke(ROUTINES.update, "routine-a", { changesProjectFiles: true })).toMatchObject({ ok: true });
    expect(store.edit).toHaveBeenLastCalledWith("routine-a", { changesProjectFiles: true });
    expect(await invoke(ROUTINES.update, "missing", { title: "t" })).toEqual({ ok: false, error: "routine-not-found" });
    store.edit.mockRejectedValueOnce(new Error("bad cron"));
    expect(await invoke(ROUTINES.update, "routine-a", { schedule: {} })).toEqual({ ok: false, error: "bad cron" });
    expect(await invoke(ROUTINES.pause, "routine-a")).toEqual({ ok: true, routine: { id: "routine-a" } });
    expect(store.pause).toHaveBeenCalledWith("routine-a", "user");
    expect(await invoke(ROUTINES.resume, "missing")).toEqual({ ok: false, error: "routine-not-found" });
  });

  it("refuses a run-now of a paused item with its own error", async () => {
    handlers.clear();
    const { registerRoutineHandlers } = await import("../routines.js");
    const deps = { ...makeDeps([]), routinesScheduler: { dispatchNow: vi.fn(async () => "paused") } };
    registerRoutineHandlers(deps as unknown as Parameters<typeof registerRoutineHandlers>[0]);
    expect(await invoke(ROUTINES.triggerNow, "routine-a")).toEqual({ ok: false, error: "paused" });
  });

  it("lists occurrences and past runs inside a bounded range", async () => {
    const deps = await setup([
      { id: "s1", routineId: "routine-w", routineFiredAt: "2026-11-03T00:00:00.000Z", preview: "" },
      { id: "s0", routineId: "routine-w", routineFiredAt: "2026-10-01T00:00:00.000Z", preview: "" },
    ]);
    const weekly = {
        id: "routine-w", trigger: "schedule", execution: "llm-session", prePrompt: "p", createdAt: "2026-10-01T00:00:00.000Z",
        schedule: { at: "2026-11-05T00:00:00.000Z", repeat: { kind: "weekly" } }, lastFiredAt: "2026-11-03T00:00:00.000Z",
        lastFailure: { kind: "error", reason: "429", firedAt: "2026-11-03T00:00:00.000Z", at: "2026-11-03T00:01:00.000Z" },
      };
    (deps.routinesStore.list as ReturnType<typeof vi.fn>).mockReturnValue([weekly]);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-04T02:20:00.000Z"));
    const result = await invoke(ROUTINES.listOccurrences, { projectRoot: "/p/a", from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" });
    now.mockRestore();
    expect(deps.routinesStore.listScheduleDisplay).toHaveBeenCalledWith({ projectRoot: "/p/a" }, { includeDismissed: true });
    expect(result).toEqual({
      ok: true,
      occurrences: [{ routineId: "routine-w", at: "2026-11-05T00:00:00.000Z", status: "scheduled" }],
      runs: [{ routineId: "routine-w", firedAt: "2026-11-03T00:00:00.000Z", status: "failed", reason: "429", sessionId: "s1" }],
      running: [],
    });
    expect(await invoke(ROUTINES.listOccurrences, { from: "2026-11-02T00:00:00.000Z", to: "2027-11-02T00:00:00.000Z" })).toEqual({ ok: false, error: "invalid-range" });
    expect(await invoke(ROUTINES.listOccurrences, { from: "x", to: "y" })).toEqual({ ok: false, error: "invalid-range" });
  });
});

describe("schedule panel IPC — review fixes", () => {
  it("rejects an add without a project", async () => {
    const deps = await setup([]);
    expect(await invoke(ROUTINES.add, { trigger: "schedule", execution: "notification-only", notificationTitle: "n" }))
      .toEqual({ ok: false, error: "project-required" });
    expect(deps.routinesStore.add).not.toHaveBeenCalled();
  });

  it("keeps a completed one-shot's run in the grid after it was dismissed", async () => {
    const deps = await setup([]);
    const done = {
      id: "once", trigger: "schedule", execution: "notification-only", notificationTitle: "n", createdAt: "2026-10-01T00:00:00.000Z",
      projectRoot: "/p/a", schedule: { at: "2026-11-03T00:00:00.000Z" }, lastFiredAt: "2026-11-03T00:00:00.000Z", dismissedAt: "2026-11-03T00:00:00.000Z",
    };
    const other = { ...done, id: "elsewhere", projectRoot: "/p/b" };
    (deps.routinesStore.list as ReturnType<typeof vi.fn>).mockImplementation((filter?: { projectRoot: string }) =>
      [done, other].filter((r) => !filter || r.projectRoot === filter.projectRoot));
    const result = await invoke(ROUTINES.listOccurrences, { projectRoot: "/p/a", from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" });
    expect(result).toEqual({ ok: true, occurrences: [], runs: [{ routineId: "once", firedAt: "2026-11-03T00:00:00.000Z", status: "done" }], running: [] });
  });
});

describe("schedule panel IPC — input shapes", () => {
  it("refuses a patch or an add with wrongly typed fields before the store sees it", async () => {
    const deps = await setup([]);
    const store = deps.routinesStore as typeof deps.routinesStore & Record<string, ReturnType<typeof vi.fn>>;
    store.edit = vi.fn();
    for (const patch of [{ title: 5 }, { prePrompt: {} }, { schedule: "daily" }, { schedule: { at: 1 } }, { schedule: { repeat: { kind: "x" } } }, { notificationBody: [] }, { changesProjectFiles: "yes" }]) {
      expect(await invoke(ROUTINES.update, "routine-a", patch), JSON.stringify(patch)).toEqual({ ok: false, error: "invalid-input" });
    }
    expect(store.edit).not.toHaveBeenCalled();
    expect(await invoke(ROUTINES.add, { projectRoot: "/p", trigger: "schedule", execution: "llm-session", prePrompt: 3 }))
      .toEqual({ ok: false, error: "invalid-input" });
    expect(deps.routinesStore.add).not.toHaveBeenCalled();
  });
});

describe("runs in progress", () => {
  it("reports the scheduler's runs in progress with the occurrences, so a view opened mid-run shows them", async () => {
    handlers.clear();
    const { registerRoutineHandlers } = await import("../routines.js");
    const running = [{ routineId: "routine-a", firedAt: "2026-11-05T00:00:00.000Z" }];
    registerRoutineHandlers({ ...makeDeps([]), routinesScheduler: { runningNow: vi.fn(() => running) } } as unknown as Parameters<typeof registerRoutineHandlers>[0]);
    const result = await invoke(ROUTINES.listOccurrences, { from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" });
    expect((result as { running: unknown }).running).toEqual(running);
  });
});

describe("대화에 연결 IPC", () => {
  const CHAT = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  async function withChats(chats: Record<string, { projectRoot?: string; noTranscript?: true }>) {
    const deps = await setup([]);
    const memory = deps.memoryManager as typeof deps.memoryManager & Record<string, unknown>;
    memory.sessions.readSessionMetadataStrict = vi.fn((id: string) => storedMetadata(chats[id]));
    memory.sessions.hasSessionTranscript = vi.fn((id: string) => chats[id] !== undefined && chats[id].noTranscript !== true);
    return deps;
  }
  const base = { trigger: "schedule", execution: "llm-session", prePrompt: "p", projectRoot: "/p/a", schedule: { at: "2030-01-01T00:00:00.000Z" } };

  it("connects only to an existing chat of the same project", async () => {
    const deps = await withChats({
      [CHAT]: { projectRoot: "/p/a" },
      "2c5f39cb-3fb2-42e3-994f-1127e4ddb538": { projectRoot: "/p/b" },
      "4e7b1c2d-0a1b-4c3d-8e9f-0123456789ab": { projectRoot: "/p/a", noTranscript: true },
    });
    deps.routinesStore.add.mockResolvedValue({ id: "new" });
    // Metadata without a transcript is no chat the list shows, and would only turn 대화 없음 at its first fire.
    expect(await invoke(ROUTINES.add, { ...base, targetSessionId: "4e7b1c2d-0a1b-4c3d-8e9f-0123456789ab" })).toEqual({ ok: false, error: "chat-not-found" });
    expect(await invoke(ROUTINES.add, { ...base, targetSessionId: "3d6a4adc-4ac3-43f4-a05a-2238f5eec649" })).toEqual({ ok: false, error: "chat-not-found" });
    expect(await invoke(ROUTINES.add, { ...base, targetSessionId: "2c5f39cb-3fb2-42e3-994f-1127e4ddb538" })).toEqual({ ok: false, error: "chat-other-project" });
    // Of no known project, so not of the default one either.
    deps.memoryManager.sessions.readSessionMetadataStrict.mockReturnValueOnce({ failure: "locked" });
    expect(await invoke(ROUTINES.add, { ...base, targetSessionId: "2c5f39cb-3fb2-42e3-994f-1127e4ddb538" })).toEqual({ ok: false, error: "session-unreadable" });
    expect(await invoke(ROUTINES.add, { ...base, targetSessionId: 7 })).toEqual({ ok: false, error: "invalid-input" });
    expect(deps.routinesStore.add).not.toHaveBeenCalled();
    expect(await invoke(ROUTINES.add, { ...base, targetSessionId: CHAT })).toEqual({ ok: true, routine: { id: "new" } });
    expect(deps.routinesStore.add).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: CHAT }));
  });

  it("relinks to a chat of the item's project, unlinks with null, and maps run-now of a 대화 없음 item", async () => {
    const deps = await withChats({ [CHAT]: { projectRoot: "/p/a" } });
    const store = deps.routinesStore as unknown as Record<string, ReturnType<typeof vi.fn>>;
    store.list = vi.fn(() => [{ id: "routine-c", trigger: "schedule", execution: "llm-session", projectRoot: "/p/b", createdAt: "x" }]);
    store.edit = vi.fn(async (id: string) => ({ id }));
    expect(await invoke(ROUTINES.update, "routine-c", { targetSessionId: CHAT })).toEqual({ ok: false, error: "chat-other-project" });
    expect(await invoke(ROUTINES.update, "routine-c", { targetSessionId: null })).toEqual({ ok: true, routine: { id: "routine-c" } });
    expect(store.edit).toHaveBeenCalledWith("routine-c", { targetSessionId: null });
    expect(await invoke(ROUTINES.update, "routine-c", { targetSessionId: 3 })).toEqual({ ok: false, error: "invalid-input" });

    handlers.clear();
    const { registerRoutineHandlers } = await import("../routines.js");
    registerRoutineHandlers({ ...makeDeps([]), routinesScheduler: { dispatchNow: vi.fn(async () => "orphaned") } } as unknown as Parameters<typeof registerRoutineHandlers>[0]);
    expect(await invoke(ROUTINES.triggerNow, "routine-c")).toEqual({ ok: false, error: "orphaned" });
  });

  it("removing a connected item never deletes the chat it entered", async () => {
    const deps = await setup([]);
    deps.routinesStore.remove.mockResolvedValue(true);
    expect(await invoke(ROUTINES.remove, "routine-a")).toEqual({ ok: true });
    expect(deps.memoryManager.sessions.listSessionsByRoutine).toHaveBeenCalledWith("routine-a");
    expect(deps.memoryManager.sessions.deleteSession).not.toHaveBeenCalled();
  });

  it("a connected item's runs open its chat", async () => {
    const deps = await setup([]);
    const store = deps.routinesStore as unknown as Record<string, ReturnType<typeof vi.fn>>;
    store.list.mockReturnValue([{ id: "routine-c", trigger: "schedule", execution: "llm-session", createdAt: "x", targetSessionId: CHAT, lastFiredAt: "2026-11-03T00:00:00.000Z" }]);
    const result = await invoke(ROUTINES.listOccurrences, { from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" });
    expect(result).toEqual({ ok: true, occurrences: [], runs: [{ routineId: "routine-c", firedAt: "2026-11-03T00:00:00.000Z", status: "done", sessionId: CHAT }], running: [] });
  });
});

it("returns persisted metrics once per fire, preserving older connected turns and old records without metrics", async () => {
  const deps = await setup([{ id: "session", routineFiredAt: "2026-11-03T00:00:00.000Z", preview: "" }]);
  const recorded = { routineId: "routine-a", firedAt: "2026-11-03T00:00:00.000Z", status: "failed", sessionId: "session", metrics: { startedAt: "2026-11-03T00:00:00.000Z", durationMs: 192000, tokens: { input: 4000, output: 100, total: 4100 } } };
  deps.routinesStore.list.mockReturnValue([{ id: "routine-a", trigger: "schedule", execution: "llm-session", lastFiredAt: "2026-11-04T00:00:00.000Z", runs: [recorded] }] as never);
  const result = await invoke(ROUTINES.listOccurrences, { from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" });
  expect(result).toMatchObject({ ok: true, runs: [recorded, { routineId: "routine-a", firedAt: "2026-11-04T00:00:00.000Z", status: "done" }] });
  expect((result as { runs: unknown[] }).runs).toHaveLength(2);
  expect((result as { runs: Array<{ metrics?: unknown }> }).runs[1]!.metrics).toBeUndefined();
});

describe("stored routine conversation links", () => {
  it.each(["orphaned", "transcript-deleted"])("omits an unopenable stored session while preserving metrics: %s", async (kind) => {
    const deps = await setup([]);
    const firedAt = "2026-11-03T00:00:00.000Z";
    const metrics = { startedAt: firedAt, durationMs: 192000, tokens: { input: 4000, output: 100, total: 4100 } };
    deps.routinesStore.list.mockReturnValue([{ id: "routine-a", trigger: "schedule", execution: "llm-session", targetSessionId: "deleted-chat", lastFiredAt: firedAt,
      ...(kind === "orphaned" ? { orphanedAt: firedAt } : {}),
      runs: [{ routineId: "routine-a", firedAt, status: "done", sessionId: "deleted-chat", metrics }],
    }] as never);
    if (kind === "transcript-deleted") deps.memoryManager.sessions.hasSessionTranscript.mockReturnValue(false);
    const result = await invoke(ROUTINES.listOccurrences, { from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" });
    expect(result).toMatchObject({ ok: true, runs: [{ routineId: "routine-a", firedAt, metrics }] });
    expect((result as { runs: Array<{ sessionId?: string }> }).runs[0]!.sessionId).toBeUndefined();
  });
});

describe("routine occurrence session checks", () => {
  it.each(["available", "metadata-deleted", "transcript-deleted"])("checks a shared session once per request across 500 runs and two routines: %s", async (availability) => {
    const deps = await setup([]);
    if (availability === "metadata-deleted") deps.memoryManager.sessions.readSessionMetadataStrict.mockReturnValue(storedMetadata(null));
    if (availability === "transcript-deleted") deps.memoryManager.sessions.hasSessionTranscript.mockReturnValue(false);
    const records = ["routine-a", "routine-b"].map((routineId, group) => ({
      id: routineId, trigger: "schedule", execution: "llm-session", targetSessionId: "shared-chat",
      runs: Array.from({ length: 250 }, (_, index) => ({ routineId, status: "done", sessionId: "shared-chat", owningChatId: "shared-chat",
        firedAt: new Date(Date.parse("2026-11-03T00:00:00.000Z") + (group * 250 + index) * 60_000).toISOString(),
      })),
    }));
    deps.routinesStore.list.mockReturnValue(records as never);
    const query = { from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" };
    const result = await invoke(ROUTINES.listOccurrences, query) as { ok: boolean; runs: Array<{ sessionId?: string; owningChatId?: string }> };
    expect(result.ok).toBe(true);
    expect(result.runs).toHaveLength(500);
    const expectedSession = availability === "transcript-deleted" ? undefined : "shared-chat";
    expect(result.runs.every((run) => run.sessionId === expectedSession && run.owningChatId === expectedSession)).toBe(true);
    expect(deps.memoryManager.sessions.hasSessionTranscript).toHaveBeenCalledTimes(1);
    // A later request must check again; a prior positive or negative result is not durable.
    await invoke(ROUTINES.listOccurrences, query);
    expect(deps.memoryManager.sessions.hasSessionTranscript).toHaveBeenCalledTimes(2);
  });

  it("keeps orphan state local to each routine when its target is shared", async () => {
    const deps = await setup([]);
    const firedAt = "2026-11-03T00:00:00.000Z";
    deps.routinesStore.list.mockReturnValue(["orphaned", "linked"].map((id) => ({
      id, trigger: "schedule", execution: "llm-session", targetSessionId: "shared-chat",
      ...(id === "orphaned" ? { orphanedAt: firedAt } : {}),
      runs: [{ routineId: id, firedAt, status: "done", sessionId: "shared-chat" }],
    })) as never);
    const result = await invoke(ROUTINES.listOccurrences, { from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z" }) as { runs: Array<{ routineId: string; sessionId?: string }> };
    expect(result.runs.find((run) => run.routineId === "orphaned")!.sessionId).toBeUndefined();
    expect(result.runs.find((run) => run.routineId === "linked")!.sessionId).toBe("shared-chat");
    expect(deps.memoryManager.sessions.hasSessionTranscript).toHaveBeenCalledTimes(1);
  });
});

it("reads only the requested main transcript through authenticated renderer IPC", async () => {
  const deps = await setup([]);
  const sessionId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa1";
  const list = deps.memoryManager.sessions as typeof deps.memoryManager.sessions & { listScheduleRunRecords: ReturnType<typeof vi.fn> };
  list.listScheduleRunRecords = vi.fn(() => []);
  const read = requiredFixture(handlers.get(ROUTINES.listChatRecords));
  expect(read({}, sessionId)).toMatchObject({ ok: false });
  await expect(invoke(ROUTINES.listChatRecords, "../sessions")).resolves.toMatchObject({ ok: false, error: "invalid-session" });
  await expect(invoke(ROUTINES.listChatRecords, sessionId)).resolves.toEqual({ ok: true, records: [], runnableRoutineIds: [] });
  expect(list.listScheduleRunRecords).toHaveBeenCalledExactlyOnceWith(sessionId);
});

it.each([
  { label: "one-shot", repeat: undefined },
  { label: "repeating", repeat: { kind: "daily" } as const },
])("keeps the reopened pre-upgrade $label result in its recorded chat", ({ repeat }) => withRoutinesStore(async ({ store, dir }) => {
  const chat = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa1";
  const otherChat = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbb2";
  const item = await store.add({
    ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build",
    targetSessionId: chat, schedule: { at: futureIso(), ...(repeat ? { repeat } : {}) },
  });
  const firedAt = requiredFixture((await store.markFired(item.id))?.lastFiredAt);
  await store.recordRunOutcome(item.id, firedAt, { ok: true }, undefined, chat);
  const file = join(dir, "routines.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  const [legacyRun] = raw.routines[0].runs;
  delete legacyRun.owningChatId;
  raw.routines[0].runs.unshift(
    { routineId: item.id, status: "done", firedAt: new Date(Date.parse(firedAt) - 2_000).toISOString() },
    { ...legacyRun, firedAt: new Date(Date.parse(firedAt) - 1_000).toISOString(), sessionId: otherChat, owningChatId: null },
  );
  await writeFile(file, JSON.stringify(raw));
  const reopened = new RoutinesStore(file);
  await reopened.load();
  const { registerRoutineHandlers } = await import("../routines.js");
  registerRoutineHandlers({ ...makeDeps([]), routinesStore: reopened } as unknown as IpcDeps);
  expect(await invoke(ROUTINES.list, { targetSessionId: chat })).toMatchObject({
    routines: [{ id: item.id, lastFiredAt: firedAt, runs: [{ sessionId: chat, firedAt, status: "done" }] }],
  });
  if (repeat) {
    expect(await reopened.edit(item.id, { targetSessionId: otherChat })).toMatchObject({ targetSessionId: otherChat });
    expect(await invoke(ROUTINES.list, { targetSessionId: chat })).toMatchObject({ routines: [] });
    const relinked = await invoke(ROUTINES.list, { targetSessionId: otherChat });
    expect(relinked).toMatchObject({ routines: [{ id: item.id, runs: [] }] });
    expect(relinked).not.toMatchObject({ routines: [{ lastFiredAt: firedAt }] });
  }
})());

it.each([{ installed: [] }, { installed: ["required-plugin"] }])("keeps run ownership local when relinking between chats (installed: $installed)", ({ installed }) => withRoutinesStore(async ({ store }) => {
  const chatA = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa1";
  const chatB = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbb2";
  const routine = await store.add({
    ...TEST_OWNER, trigger: "schedule", execution: "llm-session", prePrompt: "Check the build", targetSessionId: chatA,
    schedule: { at: futureIso(), repeat: { kind: "daily" } },
    scope: { pluginIds: { mode: "allow", ids: ["required-plugin"] }, forcedPluginIds: [], directories: [] },
  });
  const firedA = requiredFixture((await store.markFired(routine.id))?.lastFiredAt);
  const runA = requiredFixture((await store.recordRunOutcome(routine.id, firedA,
    { ok: false, kind: "error", reason: "Chat A failure" }, undefined, chatA, chatA))?.runs?.at(-1));
  const recordA = { kind: "schedule-run", id: scheduleRunKey(routine.id, firedA), title: "Digest", recordedAt: Date.now(), run: runA };
  const readRecords = vi.fn((id: string) => id === chatA ? [recordA] : []);
  const deps = makeDeps([]);
  const pluginRead = deferred<string[]>();
  const entered = deferred<void>();
  const scheduler = new RoutinesScheduler(store, () => {
    entered.resolve();
    return pluginRead.promise;
  });
  const dispatched = vi.fn();
  const skipped = vi.fn();
  scheduler.onLlmSession(dispatched);
  scheduler.onSkipped(skipped);
  const { registerRoutineHandlers } = await import("../routines.js");
  registerRoutineHandlers({
    ...deps, routinesStore: store, routinesScheduler: scheduler,
    memoryManager: { sessions: { ...deps.memoryManager.sessions, listScheduleRunRecords: readRecords } },
  } as unknown as IpcDeps);

  expect(await invoke(ROUTINES.listChatRecords, chatA)).toMatchObject({ runnableRoutineIds: [routine.id] });
  const staleClick = invoke(ROUTINES.triggerNow, routine.id, chatA);
  await entered.promise;
  await store.edit(routine.id, { targetSessionId: chatB });
  pluginRead.resolve(installed);
  expect(await staleClick).toMatchObject({ ok: false });
  expect(dispatched).not.toHaveBeenCalled();
  expect(skipped).not.toHaveBeenCalled();
  expect(await invoke(ROUTINES.list, { targetSessionId: chatA })).toMatchObject({ routines: [] });
  const inB = { targetSessionId: chatB };
  expect(await invoke(ROUTINES.list, inB)).toMatchObject({ routines: [{ runs: [] }] });
  expect(JSON.stringify(await invoke(ROUTINES.list, inB))).not.toContain("Chat A failure");
  expect(await invoke(ROUTINES.listChatRecords, chatA)).toMatchObject({ records: [recordA], runnableRoutineIds: [] });

  const firedB = requiredFixture((await store.markFired(routine.id))?.lastFiredAt);
  const runB = requiredFixture((await store.recordRunOutcome(routine.id, firedB, { ok: true }, undefined, chatB, chatB))?.runs?.at(-1));
  expect(await invoke(ROUTINES.list, inB)).toMatchObject({ routines: [{ runs: [runB], lastFiredAt: firedB }] });

  await store.edit(routine.id, { targetSessionId: chatA });
  expect(await invoke(ROUTINES.triggerNow, routine.id, chatB)).toMatchObject({ ok: false });
  expect(await invoke(ROUTINES.list, { targetSessionId: chatA })).toMatchObject({ routines: [{ runs: [runA] }] });
  expect(await invoke(ROUTINES.listChatRecords, chatA)).toMatchObject({ runnableRoutineIds: [routine.id] });
  await store.edit(routine.id, { targetSessionId: null });
  expect(await invoke(ROUTINES.triggerNow, routine.id, chatA)).toMatchObject({ ok: false });
  expect(await invoke(ROUTINES.listChatRecords, chatA)).toMatchObject({ runnableRoutineIds: [] });
})());
