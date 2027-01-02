import { beforeAll, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";
import { mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { MemoryManager } from "../../../memory/memory-manager.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { configureHostResources } from "../../../main/host-resources.js";

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
import type { IpcDeps } from "../../types.js";
import {
  defaultWorkspaceProjectPayload,
  handleChatSessions,
  markMainActiveAfterTurn,
  parseChatSessionProjectPayload,
  resolveChatNewProjectPayload,
} from "../chat.js";

describe("chat project payloads", () => {
  it("keeps project identity as projectRoot/projectName only", () => {
    expect(parseChatSessionProjectPayload({
      projectScope: "none",
      projectRoot: "  C:\\workspace\\alpha  ",
      projectName: "  alpha  ",
    })).toEqual({
      projectRoot: "C:\\workspace\\alpha",
      projectName: "alpha",
    });
    expect(parseChatSessionProjectPayload({ projectScope: "none" })).toEqual({});
  });

  it("defaults unscoped new chats to the default project", () => {
    expect(resolveChatNewProjectPayload(undefined, "C:\\Users\\example\\workspace")).toEqual({
      projectRoot: "C:\\Users\\example\\workspace",
      projectName: "default",
    });
    expect(resolveChatNewProjectPayload({ projectRoot: "  " }, "C:\\Users\\example\\workspace")).toEqual({
      projectRoot: "C:\\Users\\example\\workspace",
      projectName: "default",
    });
    expect(resolveChatNewProjectPayload({ projectName: "loose-name" }, "C:\\Users\\example\\workspace")).toEqual({
      projectRoot: "C:\\Users\\example\\workspace",
      projectName: "default",
    });
  });

  it("does not override an explicit project selection", () => {
    expect(resolveChatNewProjectPayload({
      projectRoot: "C:\\workspace\\beta",
      projectName: "beta",
    }, "C:\\Users\\example\\workspace")).toEqual({
      projectRoot: "C:\\workspace\\beta",
      projectName: "beta",
    });
  });

  it("labels the default project with the stable 'default' literal", () => {
    expect(defaultWorkspaceProjectPayload("")).toEqual({
      projectName: "default",
    });
  });
});

describe("markMainActiveAfterTurn across chat tiles", () => {
  it("moves the resume target for the primary tile only", async () => {
    const markMainActiveResume = vi.fn(async () => {});
    const base = {
      conversationLoop: {
        getSessionKind: () => "main",
        getHistory: () => [{ role: "user", content: "hello" }],
        getSessionId: () => "session-tile",
        getSessionProjectIsDefault: () => true,
        getSessionProjectContext: () => null,
      },
      memoryManager: {
        sessions: {
          updateSessionMetadata: vi.fn(async () => {}),
          markMainActiveResume,
          markMainActiveFresh: vi.fn(async () => {}),
        },
      },
    };
    await markMainActiveAfterTurn({ ...base, chatGroupId: "group-2" } as unknown as IpcDeps, "hello", "user-keyboard");
    expect(markMainActiveResume).not.toHaveBeenCalled();
    await markMainActiveAfterTurn({ ...base, chatGroupId: "main" } as unknown as IpcDeps, "hello", "user-keyboard");
    await markMainActiveAfterTurn(base as unknown as IpcDeps, "hello", "user-keyboard");
    expect(markMainActiveResume).toHaveBeenCalledTimes(2);
  });
});

describe("markMainActiveAfterTurn project metadata", () => {
  type UpdateMetadata = MemoryManager["sessions"]["updateSessionMetadata"];

  it("persists the current main session project identity without a no-project scope", async () => {
    const updateSessionMetadata = vi.fn<UpdateMetadata>(async () => {});
    const markMainActiveResume = vi.fn(async () => {});
    const deps = {
      conversationLoop: {
        getSessionKind: () => "main",
        getHistory: () => [{ role: "user", content: "hello" }],
        getSessionId: () => "session-1",
        getSessionProjectIsDefault: () => false,
        getSessionProjectContext: () => ({
          projectRoot: "C:\\workspace\\alpha",
          projectName: "alpha",
        }),
      },
      memoryManager: {
        sessions: {
          updateSessionMetadata,
          markMainActiveResume,
          markMainActiveFresh: vi.fn(async () => {}),
        },
      },
    } as unknown as IpcDeps;

    await markMainActiveAfterTurn(deps, "hello", "user-keyboard");

    expect(updateSessionMetadata).toHaveBeenCalledWith("session-1", expect.any(Function), { projectRoot: "C:\\workspace\\alpha" });
    const update = updateSessionMetadata.mock.calls[0]?.[1];
    const next = update?.({ title: "Existing title" });
    expect(next).toEqual({
      title: "Existing title",
      sessionKind: "main",
      projectRoot: "C:\\workspace\\alpha",
      projectName: "alpha",
    });
    expect(next).not.toHaveProperty("projectScope");
    expect(update?.(next ?? null)).toBeUndefined();
    expect(markMainActiveResume).toHaveBeenCalledWith("session-1");
  });

  it("does NOT persist project metadata when the session's project is the default binding (no explicit selection)", async () => {
    // Default-directory access must not persist explicit project metadata after a turn.
    const updateSessionMetadata = vi.fn<UpdateMetadata>(async () => {});
    const markMainActiveResume = vi.fn(async () => {});
    const deps = {
      conversationLoop: {
        getSessionKind: () => "main",
        getHistory: () => [{ role: "user", content: "hello" }],
        getSessionId: () => "session-1",
        getSessionProjectIsDefault: () => true,
        getSessionProjectContext: () => ({
          projectRoot: "C:\\Users\\example\\.ave\\workspace",
          projectName: "default",
        }),
      },
      memoryManager: {
        sessions: {
          updateSessionMetadata,
          markMainActiveResume,
          markMainActiveFresh: vi.fn(async () => {}),
        },
      },
    } as unknown as IpcDeps;

    await markMainActiveAfterTurn(deps, "hello", "user-keyboard");

    expect(updateSessionMetadata).not.toHaveBeenCalled();
    expect(markMainActiveResume).toHaveBeenCalledWith("session-1");
  });

  it("still persists project metadata for an explicit (non-default) project after a turn", async () => {
    const updateSessionMetadata = vi.fn<UpdateMetadata>(async () => {});
    const markMainActiveResume = vi.fn(async () => {});
    const deps = {
      conversationLoop: {
        getSessionKind: () => "main",
        getHistory: () => [{ role: "user", content: "hello" }],
        getSessionId: () => "session-1",
        getSessionProjectIsDefault: () => false,
        getSessionProjectContext: () => ({
          projectRoot: "C:\\workspace\\alpha",
          projectName: "alpha",
        }),
      },
      memoryManager: {
        sessions: {
          updateSessionMetadata,
          markMainActiveResume,
          markMainActiveFresh: vi.fn(async () => {}),
        },
      },
    } as unknown as IpcDeps;

    await markMainActiveAfterTurn(deps, "hello", "user-keyboard");

    expect(updateSessionMetadata).toHaveBeenCalledWith("session-1", expect.any(Function), { projectRoot: "C:\\workspace\\alpha" });
    expect(updateSessionMetadata.mock.calls[0]?.[1](null)).toEqual({
      sessionKind: "main",
      projectRoot: "C:\\workspace\\alpha",
      projectName: "alpha",
    });
    expect(markMainActiveResume).toHaveBeenCalledWith("session-1");
  });
});

describe("handleChatSessions row state", () => {
  it("carries the archived and unread marks the sidebar draws from", async () => {
    const listSessionsPage = vi.fn(() => [{
      id: "session-1",
      modifiedAt: new Date("2026-08-27T00:00:00Z"),
      title: "t",
      sessionKind: "main",
      archivedAt: "2026-08-27T01:00:00Z",
      unreadSince: "2026-08-27T02:00:00Z",
    }, {
      id: "session-2",
      modifiedAt: new Date("2026-08-27T00:00:00Z"),
      title: "u",
      sessionKind: "main",
    }]);
    const deps = {
      conversationLoop: { getSessionId: () => "session-1" },
      memoryManager: { sessions: { listSessionsPage } },
    } as unknown as IpcDeps;

    const { sessions } = await handleChatSessions(deps, { kind: "main" });
    expect(sessions[0]).toMatchObject({ id: "session-1", archivedAt: "2026-08-27T01:00:00Z", unreadSince: "2026-08-27T02:00:00Z" });
    expect(sessions[1]).not.toHaveProperty("archivedAt");
    expect(sessions[1]).not.toHaveProperty("unreadSince");
  });
});

describe("handleChatSessions project filters", () => {
  it("does not add a project filter when the caller requests the project sidebar list", async () => {
    const listSessionsPage = vi.fn(() => []);
    const deps = {
      conversationLoop: {
        getSessionId: () => "session-1",
      },
      memoryManager: { sessions: { listSessionsPage } },
    } as unknown as IpcDeps;

    expect(await handleChatSessions(deps, { kind: "main" })).toEqual({
      current: "session-1",
      sessions: [],
    });
    expect(listSessionsPage.mock.calls[0]?.[0]).not.toHaveProperty("projectRoot");
  });

  it("does not let an arbitrary renderer projectRoot widen the session scope", async () => {
    const listSessionsPage = vi.fn(() => []);
    const deps = {
      conversationLoop: {
        getSessionId: () => "session-1",
      },
      memoryManager: { sessions: { listSessionsPage } },
    } as unknown as IpcDeps;

    await handleChatSessions(deps, { kind: "main", projectRoot: "C:\\unapproved\\project" });

    expect(listSessionsPage.mock.calls[0]?.[0]).toMatchObject({
      projectRoot: "__ave_unauthorized_project_root__",
    });
  });
});

describe("handleChatSessions legacy default-root metadata scrub", () => {
  // Legacy default tags must not create a separate named project in the sidebar.
  const defaultRoot = realpathSync.native(tmpdir());

  it("strips projectRoot/projectName from a legacy session tagged with the default workspace root", async () => {
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(defaultRoot);
    try {
      const listSessionsPage = vi.fn(() => [{
        id: "legacy-session",
        modifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        title: "Legacy chat",
        sessionKind: "main" as const,
        projectRoot: defaultRoot,
        projectName: "workspace",
      }]);
      const deps = {
        conversationLoop: { getSessionId: () => "legacy-session" },
        memoryManager: { sessions: { listSessionsPage } },
      } as unknown as IpcDeps;

      const result = await handleChatSessions(deps, { kind: "main" });

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]).not.toHaveProperty("projectRoot");
      expect(result.sessions[0]).not.toHaveProperty("projectName");
    } finally {
      cwdSpy.mockRestore();
    }
  });

  it("keeps projectRoot/projectName for a session scoped to an explicit (non-default) project", async () => {
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(defaultRoot);
    try {
      const listSessionsPage = vi.fn(() => [{
        id: "explicit-session",
        modifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        title: "Explicit chat",
        sessionKind: "main" as const,
        projectRoot: "C:\\workspace\\alpha",
        projectName: "alpha",
      }]);
      const deps = {
        conversationLoop: { getSessionId: () => "explicit-session" },
        memoryManager: { sessions: { listSessionsPage } },
      } as unknown as IpcDeps;

      const result = await handleChatSessions(deps, { kind: "main" });

      expect(result.sessions[0]).toMatchObject({
        projectRoot: "C:\\workspace\\alpha",
        projectName: "alpha",
      });
    } finally {
      cwdSpy.mockRestore();
    }
  });
});

describe("handleChatSessions federated families", () => {
  const main = {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    modifiedAt: new Date("2026-09-03T10:00:00Z"),
    title: "main chat",
    preview: "Main reply",
    sessionKind: "main",
  };
  const routine = {
    id: "session-routine",
    modifiedAt: new Date("2026-09-03T07:00:00Z"),
    title: "아침 브리핑",
    preview: "Routine reply",
    sessionKind: "routine",
    routineId: "rt-1",
    routineTitle: "아침 브리핑",
    routineFiredAt: "2026-09-03T07:00:00.000Z",
  };
  const sideChats = [
    {
      id: "side-1",
      modifiedAt: new Date("2026-09-03T10:30:00Z"),
      title: "환경 변수 확인",
      preview: "Side reply",
      sessionKind: "main",
      originSessionId: "aaaaaaaa-1111-4111-8111-111111111111",
    },
  ];
  const runs = [
    { id: "sub-a1", modifiedAt: new Date("2026-09-03T11:00:00Z"), title: "Execute: 월간 보고서", preview: "마지막 실행 결과", sessionKind: "subagent", workBoardItemId: 7 },
    { id: "sub-a0", modifiedAt: new Date("2026-09-03T09:00:00Z"), title: "Plan: 월간 보고서", sessionKind: "subagent", workBoardItemId: 7 },
    { id: "sub-gone", modifiedAt: new Date("2026-09-03T08:00:00Z"), title: "Execute: deleted", sessionKind: "subagent", workBoardItemId: 9 },
    { id: "sub-plain", modifiedAt: new Date("2026-09-03T12:00:00Z"), title: "a spawned agent", sessionKind: "subagent" },
  ];
  const ALL_FAMILIES = ["main", "routine", "work-board", "side-chat"] as const;
  const makeDeps = () => {
    const listWorkBoardRunSessions = vi.fn(() => runs);
    const get = vi.fn(async (id: number) => id === 7
      ? { status: "found" as const, itemId: 7, item: { id: 7, title: "월간 보고서 초안", projectRoot: "C:\\ws\\alpha", projectName: "alpha" } }
      : { status: "not_found" as const, itemId: id });
    const listSessionsPage = vi.fn(() => [main, routine]);
    const listSideChatSessionsPage = vi.fn(() => sideChats);
    const deps = {
      conversationLoop: { getSessionId: () => "aaaaaaaa-1111-4111-8111-111111111111" },
      memoryManager: { sessions: { listSessionsPage, getSessionListEntry: (id: string) => [main, routine].find((row) => row.id === id) ?? null } },
      sideChatMemoryManager: { sessions: { listSessionsPage: listSideChatSessionsPage } },
      getSubAgentRunner: () => ({ getSessionActivitySnapshot: () => ({ sequence: 0, sessions: [] }), listWorkBoardRunSessions, listSubAgentSessions: () => [{ ...runs[3], originSessionId: "aaaaaaaa-1111-4111-8111-111111111111", running: true }] }),
      workBoardStore: { get },
    } as unknown as IpcDeps;
    return { deps, listWorkBoardRunSessions, listSessionsPage, listSideChatSessionsPage, get };
  };

  it("carries only the persisted child origin through the list contract", async () => {
    const { deps } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { families: ["subagent"] });
    expect(sessions).toEqual([expect.objectContaining({ id: "sub-plain", family: "subagent", originSessionId: "aaaaaaaa-1111-4111-8111-111111111111" })]);
    expect(sessions[0]).not.toHaveProperty("parentSessionId");
    expect(sessions[0]).not.toHaveProperty("running");
  });

  it("stamps a family on every row and merges the four stores by time", async () => {
    const { deps, listWorkBoardRunSessions, listSessionsPage } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { families: [...ALL_FAMILIES] });
    expect(listWorkBoardRunSessions).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(listSessionsPage).toHaveBeenCalledWith(expect.objectContaining({ kind: "all" }));
    expect(sessions.map((s) => [s.id, s.family])).toEqual([
      ["sub-a1", "work-board"],
      ["side-1", "side-chat"],
      ["aaaaaaaa-1111-4111-8111-111111111111", "main"],
      ["session-routine", "routine"],
    ]);
  });

  it("retains summaries for every conversation family without loading a transcript", async () => {
    const { deps } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { families: [...ALL_FAMILIES] });
    expect(sessions.map((session) => [session.family, session.preview])).toEqual([
      ["work-board", "마지막 실행 결과"],
      ["side-chat", "Side reply"],
      ["main", "Main reply"],
      ["routine", "Routine reply"],
    ]);
  });

  it("carries the item's title and project on a work-board row, one row per item", async () => {
    const { deps } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { families: [...ALL_FAMILIES] });
    expect(sessions[0]).toMatchObject({
      id: "sub-a1",
      family: "work-board",
      title: "월간 보고서 초안",
      preview: "마지막 실행 결과",
      sessionKind: "subagent",
      workBoardItemId: 7,
      projectRoot: "C:\\ws\\alpha",
      projectName: "alpha",
      modifiedAt: "2026-09-03T11:00:00.000Z",
    });
    expect(sessions.some((s) => ["sub-a0", "sub-gone", "sub-plain"].includes(s.id))).toBe(false);
  });

  it("carries the conversation a side chat belongs to", async () => {
    const { deps } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { families: [...ALL_FAMILIES] });
    expect(sessions.find((s) => s.id === "side-1")).toMatchObject({
      family: "side-chat",
      title: "환경 변수 확인",
      originSessionId: "aaaaaaaa-1111-4111-8111-111111111111",
    });
  });

  it("answers a family-less request from the main store alone, under its kind", async () => {
    const { deps, listWorkBoardRunSessions, listSideChatSessionsPage, listSessionsPage } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { kind: "main" });
    expect(listSessionsPage).toHaveBeenCalledWith(expect.objectContaining({ kind: "main" }));
    expect(sessions.map((s) => s.id)).toEqual(["aaaaaaaa-1111-4111-8111-111111111111", "session-routine"]);
    expect(listWorkBoardRunSessions).not.toHaveBeenCalled();
    expect(listSideChatSessionsPage).not.toHaveBeenCalled();
  });

  it("reads only the stores whose family was asked for", async () => {
    const { deps, listWorkBoardRunSessions, listSideChatSessionsPage } = makeDeps();
    const { sessions } = await handleChatSessions(deps, { families: ["main"] });
    expect(sessions.map((s) => s.id)).toEqual(["aaaaaaaa-1111-4111-8111-111111111111"]);
    expect(listWorkBoardRunSessions).not.toHaveBeenCalled();
    expect(listSideChatSessionsPage).not.toHaveBeenCalled();
  });

  it("lists nothing extra when the runner, the board or the side-chat store is not wired", async () => {
    const deps = {
      conversationLoop: { getSessionId: () => "aaaaaaaa-1111-4111-8111-111111111111" },
      memoryManager: { sessions: { listSessionsPage: vi.fn(() => [main]) } },
    } as unknown as IpcDeps;
    const { sessions } = await handleChatSessions(deps, { families: [...ALL_FAMILIES] });
    expect(sessions.map((s) => s.id)).toEqual(["aaaaaaaa-1111-4111-8111-111111111111"]);
  });
});

describe("sidebar row pages", () => {
  it("continues limit-one cursors through mixed parent and child timestamps", async () => {
    const parent = { id: "aaaaaaaa-1111-4111-8111-111111111111", title: "Parent", sessionKind: "main" as const, modifiedAt: new Date("2026-11-09") };
    const middle = { ...parent, id: "bbbbbbbb-1111-4111-8111-111111111111", modifiedAt: new Date("2026-11-07") };
    const older = { ...parent, id: "cccccccc-1111-4111-8111-111111111111", modifiedAt: new Date("2026-11-05") };
    const child = { ...parent, id: "sub-aaaaaaaa-dddddddd-1111-4111-8111-111111111111", sessionKind: "subagent" as const, originSessionId: parent.id, modifiedAt: new Date("2026-11-01"), running: false };
    const readPage = <T extends { id: string; modifiedAt: Date }>(rows: T[], options: { limit: number; before?: Date; beforeId?: string }) => rows.filter((row) => !options.before || row.modifiedAt < options.before || row.modifiedAt.getTime() === options.before.getTime() && row.id < (options.beforeId ?? "")).slice(0, options.limit);
    const deps = {
      conversationLoop: { getSessionId: () => parent.id },
      memoryManager: { sessions: { listSessionsPage: (options: Parameters<typeof readPage>[1]) => readPage([parent, middle, older], options), getSessionListEntry: (id: string) => [parent, middle, older].find((row) => row.id === id) ?? null } },
      getSubAgentRunner: () => ({ getSessionActivitySnapshot: () => ({ sequence: 0, sessions: [] }), listSubAgentSessions: (options: Parameters<typeof readPage>[1]) => readPage([child], options) }),
    } as unknown as IpcDeps;
    const seen: string[] = [];
    let cursor: { before?: string; beforeId?: string } = {};
    for (let index = 0; index < 5; index += 1) {
      const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 1, ...cursor });
      seen.push(...result.sessions.map((row) => row.id));
      const last = result.sessions.at(-1);
      if (!last) break;
      cursor = { before: last.modifiedAt, beforeId: last.id };
    }
    expect(seen).toEqual([parent.id, middle.id, older.id, child.id]);
  });

  it("continues scoped pages through tied histories in the real session repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-sidebar-scoped-cursor-"));
    const projectRoot = realpathSync.native(process.cwd());
    const otherProjectRoot = realpathSync.native(dir);
    const modifiedAt = new Date("2026-11-07T00:00:00Z");
    const idFor = (prefix: string) => `${prefix.repeat(8)}-1111-4111-8111-111111111111`;
    const first = idFor("f");
    const second = idFor("d");
    const third = idFor("b");
    try {
      const memoryManager = new MemoryManager({ aveDir: dir });
      for (const [id, root] of [
        [first, projectRoot], [idFor("e"), otherProjectRoot],
        [second, projectRoot], [idFor("c"), otherProjectRoot],
        [third, projectRoot], [idFor("a"), otherProjectRoot],
      ] as const) {
        const historyPath = join(dir, "sessions", `${id}.jsonl`);
        writeFileSync(historyPath, `${JSON.stringify({ role: "user", content: `History ${id}` })}\n`);
        await memoryManager.sessions.saveSessionMetadata(id, { sessionKind: "main", projectRoot: root });
        utimesSync(historyPath, modifiedAt, modifiedAt);
      }
      const deps = { memoryManager, conversationLoop: { getSessionId: () => first } } as unknown as IpcDeps;
      const queries = [
        { families: ["main", "subagent"] },
        { families: ["main", "subagent"], sidebar: { rootLimit: 2, expandedParentIds: [] } },
      ];
      const seen: string[] = [];
      let cursor: { before?: string; beforeId?: string } = {};
      for (const expectedIds of [[first, second], [third], []]) {
        const window = { projectRoot, limit: 2, ...cursor };
        const main = await handleChatSessions(deps, { kind: "main", ...window });
        const ids = main.sessions.map((row) => row.id);
        expect(ids).toEqual(expectedIds);
        for (const query of queries) {
          const result = await handleChatSessions(deps, { ...query, ...window });
          expect(result.sessions).toEqual(main.sessions);
        }
        seen.push(...ids);
        const last = main.sessions.at(-1);
        if (last) {
          expect(last.modifiedAt).toBe(modifiedAt.toISOString());
          cursor = { before: last.modifiedAt, beforeId: last.id };
        }
      }
      expect(seen).toEqual([first, second, third]);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("loads only the same 100 summaries as the main listing among 5000 histories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-sidebar-summary-budget-"));
    try {
      const memoryManager = new MemoryManager({ aveDir: dir });
      for (let index = 0; index < 5000; index += 1) {
        const id = `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
        writeFileSync(join(dir, "sessions", `${id}.jsonl`), `${JSON.stringify({ role: "user", content: `History ${index}` })}\n`);
      }
      const summaries = vi.spyOn(memoryManager.sessions as unknown as { readSessionSummary: (id: string) => { title: string; preview: string } }, "readSessionSummary");
      const metadata = vi.spyOn(memoryManager.sessions, "readSessionMetadataStrict");
      const deps = { memoryManager, conversationLoop: { getSessionId: () => "aaaaaaaa-1111-4111-8111-111111111111" } } as unknown as IpcDeps;
      const queries = [
        {},
        { families: ["main", "subagent"] },
        { families: ["main", "subagent"], sidebar: { rootLimit: 20, expandedParentIds: [] } },
      ];
      for (const query of queries) {
        await handleChatSessions(deps, { ...query, limit: 100 });
        expect(summaries).toHaveBeenCalledTimes(100);
        expect(metadata).toHaveBeenCalledTimes(100);
        summaries.mockClear();
        metadata.mockClear();
      }
      summaries.mockRestore();
      metadata.mockRestore();
    } finally { await cleanupTmpDir(dir); }
  });
});

describe("sidebar parent recovery", () => {
  it("looks up an off-page parent once and keeps it outside the primary cursor rows", async () => {
    const parent = { id: "aaaaaaaa-1111-4111-8111-111111111111", title: "Parent", sessionKind: "main" as const, modifiedAt: new Date("2026-11-01") };
    const children = ["bbbbbbbb", "cccccccc"].map((part, index) => ({ ...parent, projectRoot: index === 1 ? "/other-project" : undefined, id: `sub-aaaaaaaa-${part}-1111-4111-8111-111111111111`, sessionKind: "subagent" as const, originSessionId: parent.id, modifiedAt: new Date("2026-11-09"), running: true }));
    const readParent = vi.fn((id: string) => id === parent.id ? parent : null);
    const listMain = vi.fn(() => []);
    const deps = {
      conversationLoop: { getSessionId: () => parent.id },
      memoryManager: { sessions: { listSessionsPage: listMain, getSessionListEntry: readParent } },
      getSubAgentRunner: () => ({ getSessionActivitySnapshot: () => ({ sequence: 0, sessions: [] }), listSubAgentSessions: () => children }),
    } as unknown as IpcDeps;
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 2 });
    expect(result.sessions.map((row) => row.id)).toEqual([...children].sort((a, b) => b.id.localeCompare(a.id)).map((row) => row.id));
    expect(result).toMatchObject({ related: [{ id: parent.id, family: "main", modifiedAt: parent.modifiedAt.toISOString() }] });
    expect(readParent).toHaveBeenCalledExactlyOnceWith(parent.id);
    expect(listMain).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ limit: 2 }));
  });
});

it("recovers the full same-project ancestor chain for a grandchild", async () => {
  const grandparent = { id: "aaaaaaaa-1111-4111-8111-111111111111", title: "Grandparent", sessionKind: "main" as const, projectRoot: "/project", modifiedAt: new Date("2026-11-01") };
  const parent = { ...grandparent, id: "sub-aaaaaaaa-bbbbbbbb-1111-4111-8111-111111111111", title: "Parent", sessionKind: "subagent" as const, originSessionId: grandparent.id, running: false };
  const grandchild = { ...parent, id: "sub-aaaaaaaa-cccccccc-1111-4111-8111-111111111111", title: "Grandchild", originSessionId: parent.id, modifiedAt: new Date("2026-11-09") };
  const readMain = vi.fn((id: string) => id === grandparent.id ? grandparent : null);
  const readChild = vi.fn((id: string) => [parent, grandchild].find((row) => row.id === id) ?? null);
  const deps = {
    conversationLoop: { getSessionId: () => grandparent.id },
    memoryManager: { sessions: { listSessionsPage: () => [], getSessionListEntry: readMain } },
    getSubAgentRunner: () => ({ getSessionActivitySnapshot: () => ({ sequence: 0, sessions: [] }), listSubAgentSessions: () => [grandchild], getSessionListEntry: readChild }),
  } as unknown as IpcDeps;
  const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 1 });
  expect(result.sessions.map((row) => row.id)).toEqual([grandchild.id]);
  expect(result.related?.map((row) => row.id)).toEqual([parent.id, grandparent.id]);
  expect(readMain.mock.calls.filter(([id]) => id === grandparent.id)).toHaveLength(1);
});

it.each(["missing", "project-boundary", "cycle", "depth-cap"])("stops ancestor recovery at %s", async (stop) => {
  const idAt = (index: number) => `sub-aaaaaaaa-${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
  const rows = Array.from({ length: 67 }, (_, index) => ({ id: idAt(index), originSessionId: idAt(index + 1), sessionKind: "subagent" as const, projectRoot: "/project", modifiedAt: new Date("2026-11-09"), running: false }));
  const [first, second] = rows;
  if (!first || !second) throw new Error("missing-ancestor-fixture");
  if (stop === "cycle") second.originSessionId = first.id;
  if (stop === "project-boundary") second.projectRoot = "/other";
  const read = vi.fn((id: string) => stop === "missing" ? null : rows.find((row) => row.id === id) ?? null);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const deps = {
      conversationLoop: { getSessionId: () => first.id },
      memoryManager: { sessions: { listSessionsPage: () => [], getSessionListEntry: () => null } },
      getSubAgentRunner: () => ({ getSessionActivitySnapshot: () => ({ sequence: 0, sessions: [] }), listSubAgentSessions: () => [first], getSessionListEntry: read }),
    } as unknown as IpcDeps;
    const result = await handleChatSessions(deps, { families: ["subagent"], limit: 1 });
    expect(result.related).toHaveLength(stop === "depth-cap" ? 64 : stop === "cycle" ? 1 : 0);
    expect(read).toHaveBeenCalledTimes(stop === "depth-cap" ? 64 : 1);
    if (stop === "depth-cap") expect(error).toHaveBeenCalledExactlyOnceWith(
      "[chat] session-ancestor-depth-exceeded: session ancestry exceeds the depth contract",
      { sessionId: first.id, ancestorId: idAt(65), maxDepth: 64 },
    );
    else expect(error).not.toHaveBeenCalled();
  } finally { error.mockRestore(); }
});

it("includes off-page running children and their ancestors without changing the primary cursor or project scope", async () => {
  const root = { id: "aaaaaaaa-1111-4111-8111-111111111111", title: "Parent", sessionKind: "main" as const, modifiedAt: new Date("2026-11-01") };
  const newest = { ...root, id: "bbbbbbbb-1111-4111-8111-111111111111", modifiedAt: new Date("2026-11-09") };
  const child = { ...root, id: "sub-aaaaaaaa-cccccccc-1111-4111-8111-111111111111", sessionKind: "subagent" as const, originSessionId: root.id };
  const list = vi.fn(() => [newest]);
  const read = vi.fn((id: string) => id === child.id ? child : null);
  const deps = {
    conversationLoop: { getSessionId: () => newest.id },
    memoryManager: { sessions: { listSessionsPage: list, getSessionListEntry: (id: string) => id === root.id ? root : null } },
    getSubAgentRunner: () => ({ listSubAgentSessions: () => [], getSessionListEntry: read,
      getSessionActivitySnapshot: () => ({ sequence: 1, sessions: [{ sessionId: child.id, sequence: 1, running: true, attention: false }] }) }),
  } as unknown as IpcDeps;
  const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 1 });
  expect(result.sessions.map((row) => row.id)).toEqual([newest.id]);
  expect(result.related?.map((row) => row.id)).toEqual([child.id, root.id]);
  expect(result.related?.every((row) => !Object.hasOwn(row, "running"))).toBe(true);
  expect(read).toHaveBeenCalledExactlyOnceWith(child.id);
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));
  const outside = await handleChatSessions(deps, { families: ["subagent"], projectRoot: "/unauthorized", limit: 1 });
  expect(outside.related).toEqual([]);
});

describe("authoritative sidebar projection", () => {
  const root = { id: "aaaaaaaa-1111-4111-8111-111111111111", title: "Old parent", sessionKind: "main" as const, modifiedAt: new Date("2026-11-01") };
  const child = { ...root, id: "sub-aaaaaaaa-bbbbbbbb-1111-4111-8111-111111111111", title: "Running child", sessionKind: "subagent" as const, originSessionId: root.id };
  const recent = Array.from({ length: 21 }, (_, index) => ({ ...root, id: `${(index + 1).toString(16).padStart(8, "0")}-2222-4222-8222-222222222222`, modifiedAt: new Date(Date.parse("2026-11-09") - index * 60_000) }));
  const newest = recent[0];
  if (!newest) throw new Error("missing-recent-session-fixture");
  function fixture() {
    let roots = [root, ...recent];
    let active = true;
    let attention = false;
    const listChildren = vi.fn((options: { originSessionId?: string }) => options.originSessionId === root.id ? [child] : []);
    const runner = {
      listSubAgentSessions: listChildren,
      createSidebarListing() { return this; }, listSubAgentSessionParents: () => [{ originSessionId: root.id }],
      getSessionListEntry: (id: string) => id === child.id ? child : null,
      getSessionActivitySnapshot: () => ({ sequence: 1, sessions: [{ sessionId: child.id, sequence: 1, running: active, attention }] }),
    };
    const deps = {
      conversationLoop: { getSessionId: () => newest.id },
      memoryManager: { sessions: { listSessionsPage: () => roots, getSessionListEntry: (id: string) => roots.find((row) => row.id === id) ?? null } },
      getSubAgentRunner: () => runner,
    } as unknown as IpcDeps;
    return {
      deps,
      listChildren,
      stop: () => { active = false; attention = false; },
      waitForAnswer: () => { active = false; attention = true; },
      deleteParent: () => { roots = roots.filter((row) => row.id !== root.id); },
      addRoot: (entry: typeof root) => { roots.push(entry); },
      archiveParent: () => { roots = roots.map((row) => row.id === root.id ? { ...row, archivedAt: "2026-11-10T00:00:00Z" } : row); },
    };
  }

  it.each(["running", "attention"])("retains an archived parent as context for its %s child", async (state) => {
    const { deps, archiveParent, waitForAnswer, stop } = fixture();
    archiveParent();
    if (state === "attention") waitForAnswer();
    const options = { families: ["main", "subagent"], limit: 100, sidebar: { rootLimit: 6, expandedParentIds: [], showArchived: false } };
    const active = await handleChatSessions(deps, options);
    expect(active.sidebar?.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: root.id, archivedAt: "2026-11-10T00:00:00Z", context: true }),
      expect.objectContaining({ id: child.id, [state]: true }),
    ]));
    expect(active.sidebar?.hasArchived).toBe(true);
    stop();
    const completed = await handleChatSessions(deps, options);
    expect(completed.sidebar?.rows.some((row) => row.id === root.id)).toBe(false);
    const shown = await handleChatSessions(deps, { ...options, sidebar: { ...options.sidebar, rootLimit: 100, showArchived: true } });
    expect(shown.sidebar?.rows.find((row) => row.id === root.id)).toMatchObject({ archivedAt: "2026-11-10T00:00:00Z", context: false });
  });

  it("decides archived descendant visibility in the main projection", async () => {
    const archivedChild = { ...child, archivedAt: "2026-11-10T00:00:00Z" };
    const deps = {
      conversationLoop: { getSessionId: () => root.id },
      memoryManager: { sessions: { listSessionsPage: () => [root], getSessionListEntry: () => root } },
      getSubAgentRunner: () => ({ listSubAgentSessions: () => [archivedChild], getSessionActivitySnapshot: () => ({ sessions: [] }), createSidebarListing() { return this; }, listSubAgentSessionParents: () => [{ originSessionId: root.id }] }),
    } as unknown as IpcDeps;
    const options = { families: ["main", "subagent"], sidebar: { rootLimit: 20, expandedParentIds: [] } };
    expect((await handleChatSessions(deps, options)).sidebar?.rows.map((row) => row.id)).toEqual([root.id]);
    const shown = await handleChatSessions(deps, { ...options, sidebar: { ...options.sidebar, showArchived: true } });
    expect(shown.sidebar?.rows.map((row) => row.id)).toEqual(expect.arrayContaining([root.id, child.id]));
  });

  it.each([6, 20])("keeps active ancestry outside the %i visible roots and stamps activity in the same response", async (rootLimit) => {
    const { deps } = fixture();
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { rootLimit, expandedParentIds: [] } });
    expect(result.sidebar?.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: root.id, hasChildren: true }),
      expect.objectContaining({ id: child.id, running: true, attention: false }),
    ]));
    expect(result.sidebar?.rows).toHaveLength(rootLimit + 2);
    expect(result.sidebar?.hiddenRoots).toEqual({ "": 21 - rootLimit });
  });

  it("loads off-page children by their direct parent on expansion and keeps the primary cursor page", async () => {
    const { deps, stop, listChildren } = fixture();
    stop();
    const collapsed = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { rootLimit: 100, expandedParentIds: [] } });
    expect(collapsed.sidebar?.rows.some((row) => row.id === child.id)).toBe(false);
    expect(collapsed.sidebar?.rows.find((row) => row.id === root.id)?.hasChildren).toBe(true);
    const expanded = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { rootLimit: 100, expandedParentIds: [root.id] } });
    expect(listChildren).toHaveBeenCalledWith(expect.objectContaining({ originSessionId: root.id }));
    expect(expanded.sidebar?.rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: child.id, running: false })]));
    expect(expanded.sessions).toEqual(collapsed.sessions);
  });

  it("retains an attention branch after it stops running", async () => {
    const { deps, waitForAnswer } = fixture();
    waitForAnswer();
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { rootLimit: 6, expandedParentIds: [] } });
    expect(result.sidebar?.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: root.id }),
      expect.objectContaining({ id: child.id, running: false, attention: true }),
    ]));
  });

  it("uses the first matching spelling for project page counts and distinguishes empty from absent project lists", async () => {
    const { deps, stop } = fixture();
    stop();
    const sidebar = { rootLimit: 1, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [
      { id: "first", projectRoot: "d:/work", modifiedAt: "2026-11-12T00:00:00.000Z" },
      { id: "second", projectRoot: "D:/WORK/", modifiedAt: "2026-11-11T00:00:00.000Z" },
    ] };
    const page = async (projectRoots?: string[]) => (await handleChatSessions(deps, {
      families: ["main"], limit: 100, sidebar: { ...sidebar, projectRoots },
    })).sidebar;
    const grouped = await page(["D:\\Work", "d:/work"]);
    expect(grouped?.visibleSurfaceIds).toEqual(["first"]);
    expect(grouped?.hiddenRoots["D:\\Work"]).toBe(1);
    expect((await page([]))?.visibleSurfaceIds).toEqual(["first"]);
    expect((await page())?.visibleSurfaceIds).toEqual(["first", "second"]);
  });

  it("pages surfaces with sessions under the default project and favors sessions on timestamp ties", async () => {
    const { deps, stop } = fixture();
    stop();
    const sidebar = { rootLimit: 2, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [
      { id: "new-surface", projectRoot: "/default", modifiedAt: "2026-11-10T00:00:00.000Z" },
      { id: "zz-tied-surface", projectRoot: "/default", modifiedAt: newest.modifiedAt.toISOString() },
    ] };
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar });
    expect(result.sidebar?.rows.map((row) => row.id)).toEqual([newest.id]);
    expect(result.sidebar?.visibleSurfaceIds).toEqual(["new-surface"]);
    expect(result.sidebar?.hiddenRoots).toEqual({ "/default": 22 });
    const more = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, rootLimits: { "/default": 3 } } });
    expect(more.sidebar?.visibleSurfaceIds).toEqual(["new-surface", "zz-tied-surface"]);
    expect(more.sidebar?.hiddenRoots).toEqual({ "/default": 21 });
    const pinned = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, pinnedSessionIds: [root.id] } });
    // A pinned conversation has its own section above the recent ones, so it never takes one of the recent rows' places.
    expect(pinned.sidebar?.rows.map((row) => row.id).sort()).toEqual([root.id, newest.id].sort());
    expect(pinned.sidebar?.visibleSurfaceIds).toEqual(["new-surface"]);
    expect(pinned.sidebar?.hiddenRoots).toEqual({ "/default": 21 });
  });

  it("keeps the conversations and surfaces the window names outside the page", async () => {
    const { deps, stop } = fixture();
    stop();
    const sidebar = { rootLimit: 2, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [
      { id: "new-surface", projectRoot: "/default", modifiedAt: "2026-11-10T00:00:00.000Z" },
      { id: "old-surface", projectRoot: "/default", modifiedAt: "2020-01-01T00:00:00.000Z" },
    ] };
    const paged = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar });
    expect(paged.sidebar?.rows.map((row) => row.id)).not.toContain(root.id);
    expect(paged.sidebar?.visibleSurfaceIds).toEqual(["new-surface"]);
    // A conversation open in a pane and a terminal on screen, asking for attention or exited stay past the page, as the
    // selected conversation does.
    const kept = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, keptSessionIds: [root.id], keptSurfaceIds: ["old-surface"] } });
    expect(kept.sidebar?.rows.map((row) => row.id)).toContain(root.id);
    expect(kept.sidebar?.visibleSurfaceIds).toEqual(["new-surface", "old-surface"]);
    expect(kept.sidebar?.hiddenRoots).toEqual({ "/default": (paged.sidebar?.hiddenRoots["/default"] ?? 0) - 2 });
  });

  // Owner decision 2026-12-11: a page or terminal a conversation created is listed under it, not as a root of its own.
  it("lists a created surface with its conversation, outside the page, and keeps the user's surfaces as roots", async () => {
    const { deps, stop } = fixture();
    stop();
    const at = "2026-11-10T00:00:00.000Z";
    const userPage = { id: "user-page", projectRoot: "/default", modifiedAt: at };
    const sidebar = { rootLimit: 2, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [userPage] };
    const baseline = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar });
    const created = { ...sidebar, surfaces: [
      userPage,
      { id: "newest-page", projectRoot: "/default", modifiedAt: at, creator: { sessionId: newest.id } },
      { id: "root-page", projectRoot: "/default", modifiedAt: at, creator: { sessionId: root.id } },
      // The sub-agent is not listed while its branch is closed: its page goes under the parent.
      { id: "sub-page", projectRoot: "/default", modifiedAt: at, creator: { sessionId: child.id, directParentSessionId: root.id } },
      { id: "orphan-page", projectRoot: "/default", modifiedAt: "2020-01-01T00:00:00.000Z", creator: { sessionId: "cccccccc-1111-4111-8111-111111111111" } },
    ] };
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: created });
    expect(result.sidebar?.rows.map((row) => row.id)).toEqual([newest.id]);
    expect(result.sidebar?.visibleSurfaceIds).toEqual(["user-page", "newest-page"]);
    // The created pages take no place; the one whose creator is gone is a root again and counts.
    expect(result.sidebar?.hiddenRoots).toEqual({ "/default": (baseline.sidebar?.hiddenRoots["/default"] ?? 0) + 1 });
    // A page on screen keeps the conversation it sits under, as a kept sub-agent keeps its parent.
    const kept = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...created, keptSurfaceIds: ["sub-page"] } });
    expect(kept.sidebar?.rows.map((row) => row.id)).toContain(root.id);
    expect(kept.sidebar?.visibleSurfaceIds).toEqual(expect.arrayContaining(["root-page", "sub-page"]));
  });

  describe("a kept conversation older than the listed page", () => {
    const older = { families: ["main", "subagent"], limit: 2 };
    const sidebar = { rootLimit: 1, expandedParentIds: [] };

    it("is read by id, once, and takes no place among the hidden rows", async () => {
      const { deps, stop } = fixture();
      stop();
      const read = vi.spyOn(deps.memoryManager.sessions, "getSessionListEntry");
      const paged = await handleChatSessions(deps, { ...older, sidebar });
      expect(paged.sidebar?.rows.map((row) => row.id)).toEqual([newest.id]);
      expect(paged.sidebar?.hiddenRoots).toEqual({ "": 1 });
      read.mockClear();
      const kept = await handleChatSessions(deps, { ...older, sidebar: { ...sidebar, keptSessionIds: [root.id, root.id] } });
      expect(kept.sidebar?.rows.map((row) => row.id)).toEqual([newest.id, root.id]);
      expect(kept.sidebar?.hiddenRoots).toEqual({ "": 1 });
      expect(read.mock.calls.filter(([id]) => id === root.id)).toHaveLength(1);
    });

    it("keeps to the requested families and project", async () => {
      const { deps, stop } = fixture();
      stop();
      const subagentsOnly = await handleChatSessions(deps, { ...older, families: ["subagent"], sidebar: { ...sidebar, keptSessionIds: [root.id] } });
      expect(subagentsOnly.sidebar?.rows.map((row) => row.id)).not.toContain(root.id);
      const otherProject = await handleChatSessions(deps, { ...older, projectRoot: "/elsewhere", sidebar: { ...sidebar, keptSessionIds: [root.id] } });
      expect(otherProject.sidebar?.rows.map((row) => row.id)).not.toContain(root.id);
    });

    it("skips an id that no longer names a conversation", async () => {
      const { deps, stop, deleteParent } = fixture();
      stop();
      deleteParent();
      const kept = await handleChatSessions(deps, { ...older, sidebar: { ...sidebar, keptSessionIds: [root.id] } });
      expect(kept.sidebar?.rows.map((row) => row.id)).toEqual([newest.id]);
    });
  });

  it("rejects kept lists holding entries that are not ids, and accepts their absence", async () => {
    const { deps, stop } = fixture();
    stop();
    const sidebar = { rootLimit: 2, expandedParentIds: [] };
    await expect(handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, keptSessionIds: [root.id, "not an id"] } }))
      .rejects.toThrow("Invalid sidebar query");
    await expect(handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, keptSurfaceIds: ["tab", 7 as unknown as string] } }))
      .rejects.toThrow("Invalid sidebar query");
    await expect(handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, keptSessionIds: "x" as unknown as string[] } }))
      .rejects.toThrow("Invalid sidebar query");
    expect((await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar })).sidebar?.rows).toHaveLength(2);
  });

  it("samples live activity after an awaited ancestor lookup", async () => {
    const item = deferred<{ status: "found"; item: { title: string } }>();
    let running = false;
    const deps = {
      conversationLoop: { getSessionId: () => "elsewhere" },
      memoryManager: { sessions: { listSessionsPage: () => [], getSessionListEntry: () => null } },
      workBoardStore: { get: () => item.promise },
      getSubAgentRunner: () => ({
        listSubAgentSessions: () => [child], createSidebarListing() { return this; }, listSubAgentSessionParents: () => [{ originSessionId: root.id }],
        getSessionListEntry: (id: string) => id === root.id ? { ...root, sessionKind: "subagent", workBoardItemId: 1 } : null,
        getSessionActivitySnapshot: () => ({ sequence: 1, sessions: [{ sessionId: child.id, sequence: 1, running, attention: false }] }),
      }),
    } as unknown as IpcDeps;
    const response = handleChatSessions(deps, { families: ["subagent"], limit: 100, sidebar: { rootLimit: 6, expandedParentIds: [] } });
    running = true;
    item.resolve({ status: "found", item: { title: "Ancestor" } });
    expect((await response).sidebar?.rows.find((row) => row.id === child.id)?.running).toBe(true);
  });

  it("shares the default root budget with removed-project sessions and surfaces", async () => {
    const { deps, stop, addRoot } = fixture();
    stop();
    const orphan = { ...root, id: "ffffffff-1111-4111-8111-111111111111", projectRoot: "/removed", modifiedAt: new Date("2026-11-10") };
    addRoot(orphan);
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: {
      rootLimit: 2, expandedParentIds: [], projectRoots: ["/default", "/open"], defaultProjectRoot: "/default",
      surfaces: [{ id: "orphan-surface", projectRoot: "/detached", modifiedAt: "2026-11-11T00:00:00.000Z" }],
    } });
    expect(result.sidebar?.rows.map((row) => row.id)).toEqual([orphan.id]);
    expect(result.sidebar?.visibleSurfaceIds).toEqual(["orphan-surface"]);
    expect(result.sidebar?.hiddenRoots).toEqual({ "/default": 22 });
  });

  it("bounds raw parent and pinned inputs before filtering them", async () => {
    const { deps, stop, listChildren } = fixture();
    stop();
    const oversized = [...Array.from({ length: 100 }, () => "invalid"), root.id];
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: {
      rootLimit: 2, expandedParentIds: oversized, pinnedSessionIds: oversized,
    } });
    expect(result.sidebar?.rows.map((row) => row.id)).toEqual(recent.slice(0, 2).map((row) => row.id));
    expect(listChildren).toHaveBeenCalledOnce();
    expect(listChildren).not.toHaveBeenCalledWith(expect.objectContaining({ originSessionId: root.id }));
  });

  it("counts a bound pane chat as surface context and retains that surface for a running descendant", async () => {
    let running = true;
    const side = { ...root, paneTabId: "pane" };
    const deps = {
      conversationLoop: { getSessionId: () => "elsewhere" },
      memoryManager: { sessions: { listSessionsPage: () => [newest], getSessionListEntry: () => null } },
      sideChatMemoryManager: { sessions: { listSessionsPage: () => [side], getSessionListEntry: (id: string) => id === side.id ? side : null } },
      getSubAgentRunner: () => ({
        listSubAgentSessions: () => [], createSidebarListing() { return this; }, listSubAgentSessionParents: () => [{ originSessionId: side.id }],
        getSessionListEntry: (id: string) => id === child.id ? child : null,
        getSessionActivitySnapshot: () => ({ sequence: 1, sessions: [{ sessionId: child.id, sequence: 1, running, attention: false }] }),
      }),
    } as unknown as IpcDeps;
    const surface = { id: "pane", modifiedAt: root.modifiedAt.toISOString(), boundSessionIds: [side.id] };
    const sidebar = { rootLimit: 1, expandedParentIds: [], surfaces: [surface] };
    const options = { families: ["main", "subagent", "side-chat"], limit: 100, sidebar };
    const active = await handleChatSessions(deps, options);
    expect(active.sidebar?.rows.map((row) => row.id)).toEqual(expect.arrayContaining([newest.id, side.id, child.id]));
    expect(active.sidebar?.visibleSurfaceIds).toEqual(["pane"]);
    expect(active.sidebar?.hiddenRoots).toEqual({});
    running = false;
    const stopped = await handleChatSessions(deps, options);
    expect(stopped.sidebar?.rows.map((row) => row.id)).toEqual([newest.id]);
    expect(stopped.sidebar?.visibleSurfaceIds).toEqual([]);
    expect(stopped.sidebar?.hiddenRoots).toEqual({ "": 1 });
    const unbound = await handleChatSessions(deps, { ...options, sidebar: { ...sidebar, rootLimit: 100, surfaces: [] } });
    expect(unbound.sidebar?.rows.some((row) => row.id === side.id)).toBe(false);
    const oversizedMembership = await handleChatSessions(deps, { ...options, sidebar: { ...sidebar, rootLimit: 100, surfaces: [{ ...surface, boundSessionIds: [...Array.from({ length: 100 }, () => "invalid"), side.id] }] } });
    expect(oversizedMembership.sidebar?.rows.some((row) => row.id === side.id)).toBe(false);
  });

  it("lists a work panel's tab with the conversation that owns the panel, after its creator", async () => {
    const { deps, stop } = fixture();
    stop();
    const at = "2026-11-10T00:00:00.000Z";
    const sidebar = { rootLimit: 1, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [
      { id: "panel-terminal", projectRoot: "/default", modifiedAt: at, panelOwner: newest.id },
      // A creator that is listed wins over the panel holding the tab.
      { id: "created-in-other-panel", projectRoot: "/default", modifiedAt: at, creator: { sessionId: newest.id }, panelOwner: root.id },
    ] };
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar });
    expect(result.sidebar?.rows.map((row) => row.id)).toEqual([newest.id]);
    expect(result.sidebar?.visibleSurfaceIds).toEqual(["panel-terminal", "created-in-other-panel"]);
  });

  it("refuses a sidebar query whose surface names a creator or panel owner that is not a session", async () => {
    const { deps, stop } = fixture();
    stop();
    const at = "2026-11-10T00:00:00.000Z";
    const query = (surface: Record<string, unknown>) => handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: {
      rootLimit: 5, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [{ id: "tab", projectRoot: "/default", modifiedAt: at, ...surface }],
    } });
    await expect(query({ panelOwner: "not a session id" })).rejects.toThrow("panel owner is not a session");
    await expect(query({ panelOwner: "" })).rejects.toThrow("panel owner is not a session");
    await expect(query({ creator: { sessionId: "not a session id" } })).rejects.toThrow("creator names no session");
    await expect(query({ creator: "abc" })).rejects.toThrow("creator is not an object");
    await expect(query({ creator: { sessionId: newest.id, directParentSessionId: 7 } })).rejects.toThrow("creator's parent is not a session");
    // Absent fields name nobody, and the surface is a root.
    expect((await query({})).sidebar?.visibleSurfaceIds).toEqual(["tab"]);
  });

  it("lists a page under an archived creator that is listed for being selected, and does not count it as a root", async () => {
    const { deps, stop, archiveParent } = fixture();
    stop();
    archiveParent();
    const page = { id: "archived-page", projectRoot: "/default", modifiedAt: "2026-11-10T00:00:00.000Z", creator: { sessionId: root.id } };
    const sidebar = { rootLimit: 100, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [page], selectedSessionId: root.id };
    const result = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar });
    // The selected archived conversation is listed (as context), so the renderer nests its page under it: main must agree.
    const listed = result.sidebar?.rows.find((row) => row.id === root.id);
    expect(listed?.context).toBe(true);
    expect(result.sidebar?.visibleSurfaceIds).toEqual(["archived-page"]);
    const narrow = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, rootLimit: 1, surfaces: [{ ...page, modifiedAt: "2030-01-01T00:00:00.000Z" }] } });
    // Nested, the newer page takes no root place: the one place goes to the newest conversation, and the page still shows
    // under its creator.
    expect(narrow.sidebar?.visibleSurfaceIds).toEqual(["archived-page"]);
    expect(narrow.sidebar?.rows.map((row) => row.id)).toContain(newest.id);
  });

  it("keeps a page whose creator is archived as a root, so it stays reachable", async () => {
    const { deps, stop, archiveParent } = fixture();
    stop();
    archiveParent();
    const page = { id: "archived-page", projectRoot: "/default", modifiedAt: "2026-11-10T00:00:00.000Z", creator: { sessionId: root.id } };
    const sidebar = { rootLimit: 100, expandedParentIds: [], defaultProjectRoot: "/default", surfaces: [page] };
    const hidden = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar });
    expect(hidden.sidebar?.rows.map((row) => row.id)).not.toContain(root.id);
    expect(hidden.sidebar?.visibleSurfaceIds).toEqual(["archived-page"]);
    // Shown with the archive, the conversation is listed and the page goes back under it.
    const shown = await handleChatSessions(deps, { families: ["main", "subagent"], limit: 100, sidebar: { ...sidebar, showArchived: true } });
    expect(shown.sidebar?.rows.map((row) => row.id)).toContain(root.id);
    expect(shown.sidebar?.visibleSurfaceIds).toEqual(["archived-page"]);
  });

  it("keeps a page its own pane chat created as a root, never under that chat", async () => {
    const side = { ...root, paneTabId: "pane" };
    const deps = {
      conversationLoop: { getSessionId: () => "elsewhere" },
      memoryManager: { sessions: { listSessionsPage: () => [newest], getSessionListEntry: () => null } },
      sideChatMemoryManager: { sessions: { listSessionsPage: () => [side], getSessionListEntry: (id: string) => id === side.id ? side : null } },
      getSubAgentRunner: () => ({
        listSubAgentSessions: () => [], createSidebarListing() { return this; }, listSubAgentSessionParents: () => [], getSessionListEntry: () => null,
        getSessionActivitySnapshot: () => ({ sequence: 1, sessions: [] }),
      }),
    } as unknown as IpcDeps;
    const surface = { id: "pane", modifiedAt: root.modifiedAt.toISOString(), boundSessionIds: [side.id], creator: { sessionId: side.id } };
    const options = { families: ["main", "subagent", "side-chat"], limit: 100 };
    const paged = await handleChatSessions(deps, { ...options, sidebar: { rootLimit: 1, expandedParentIds: [], surfaces: [surface] } });
    expect(paged.sidebar?.hiddenRoots).toEqual({ "": 1 });
    const all = await handleChatSessions(deps, { ...options, sidebar: { rootLimit: 2, expandedParentIds: [], surfaces: [surface] } });
    expect(all.sidebar?.visibleSurfaceIds).toEqual(["pane"]);
    expect(all.sidebar?.rows.map((row) => row.id)).toEqual(expect.arrayContaining([newest.id, side.id]));
  });

  it("removes a deleted parent while keeping its surviving running child reachable", async () => {
    const { deps, deleteParent } = fixture();
    const options = { families: ["main", "subagent"], limit: 100, sidebar: { rootLimit: 6, expandedParentIds: [] } };
    expect((await handleChatSessions(deps, options)).sidebar?.rows.some((row) => row.id === root.id)).toBe(true);
    deleteParent();
    const result = await handleChatSessions(deps, options);
    expect(result.sidebar?.rows.some((row) => row.id === root.id)).toBe(false);
    expect(result.sidebar?.rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: child.id, running: true })]));
  });
});
