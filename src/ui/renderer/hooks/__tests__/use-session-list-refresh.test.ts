// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionListQuery, SessionListResult, SessionListRow } from "../../../../shared/session-lookup.js";
import type { AveApi } from "../../types.js";
import { useSessionList } from "../use-sessions.js";

function makeRow(id: string, title: string, overrides: Partial<SessionListRow> = {}): SessionListRow {
  return {
    id,
    title,
    modifiedAt: "2026-12-01T00:00:00.000Z",
    sessionKind: "main",
    family: "main",
    ...overrides,
  };
}

function makeApi(responses: () => SessionListResult): {
  api: AveApi;
  chatSessions: ReturnType<typeof vi.fn>;
} {
  const chatSessions = vi.fn(async (_query?: SessionListQuery) => responses());
  const api = {
    chatSessions,
    onAgentSpawnEvent: vi.fn(() => () => {}),
  } as unknown as AveApi;
  return { api, chatSessions };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useSessionList", () => {
  it("does not re-render when refreshSessions returns an identical sidebar projection", async () => {
    const { api } = makeApi(() => ({
      current: "sess-1",
      sessions: [],
      sidebar: {
        rows: [
          makeRow("sess-1", "First chat", { preview: "Latest reply", running: false }),
          makeRow("sess-2", "Second chat", { projectRoot: "/work/alpha" }),
        ],
        hiddenRoots: { "/work/alpha": 3 },
        hasArchived: false,
        visibleSurfaceIds: ["terminal:1"],
      },
    }));

    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useSessionList(api);
    });

    await act(async () => {
      await result.current.refreshSessions();
    });

    expect(result.current.sessionsLoaded).toBe(true);
    const rendersAfterFirstLoad = renders;
    const firstSessions = result.current.sessions;
    const firstHiddenRoots = result.current.hiddenRoots;
    const firstVisibleSurfaceIds = result.current.visibleSurfaceIds;

    await act(async () => {
      await result.current.refreshSessions();
    });

    expect(renders).toBe(rendersAfterFirstLoad);
    expect(result.current.sessions).toBe(firstSessions);
    expect(result.current.hiddenRoots).toBe(firstHiddenRoots);
    expect(result.current.visibleSurfaceIds).toBe(firstVisibleSurfaceIds);
  });

  it("compares sidebar query options structurally without JSON.stringify and refetches only on real changes", async () => {
    const { api, chatSessions } = makeApi(() => ({
      current: "",
      sessions: [],
      sidebar: { rows: [], hiddenRoots: {} },
    }));

    const { result } = renderHook(() => useSessionList(api));
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      act(() => {
        result.current.configureSessions({
          rootLimit: 20,
          rootLimits: { "/work/alpha": 20, "/work/beta": 6 },
          expandedParentIds: ["sess-1"],
          selectedSessionId: "sess-1",
          keptSessionIds: ["sess-1"],
          keptSurfaceIds: ["browser:1"],
          pinnedSessionIds: ["sess-2"],
          showArchived: false,
          defaultProjectRoot: "/work/alpha",
          projectRoots: ["/work/alpha", "/work/beta"],
          surfaces: [{
            id: "browser:1",
            projectRoot: "/work/alpha",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            boundSessionIds: ["sess-1"],
            creator: { sessionId: "sess-1" },
          }],
        });
      });

      await waitFor(() => expect(chatSessions).toHaveBeenCalledTimes(1));

      act(() => {
        result.current.configureSessions({
          rootLimit: 20,
          rootLimits: { "/work/beta": 6, "/work/alpha": 20 },
          expandedParentIds: ["sess-1"],
          selectedSessionId: "sess-1",
          keptSessionIds: ["sess-1"],
          keptSurfaceIds: ["browser:1"],
          pinnedSessionIds: ["sess-2"],
          showArchived: false,
          defaultProjectRoot: "/work/alpha",
          projectRoots: ["/work/alpha", "/work/beta"],
          surfaces: [{
            id: "browser:1",
            projectRoot: "/work/alpha",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            boundSessionIds: ["sess-1"],
            creator: { sessionId: "sess-1" },
          }],
        });
      });

      const stringifyCallsAfterNoop = stringifySpy.mock.calls.length;
      expect(stringifyCallsAfterNoop).toBe(0);
      expect(chatSessions).toHaveBeenCalledTimes(1);

      act(() => {
        result.current.configureSessions({
          rootLimit: 20,
          rootLimits: { "/work/alpha": 20, "/work/beta": 6 },
          expandedParentIds: ["sess-1"],
          selectedSessionId: "sess-1",
          keptSessionIds: ["sess-1"],
          keptSurfaceIds: ["browser:1"],
          pinnedSessionIds: ["sess-2"],
          showArchived: true,
          defaultProjectRoot: "/work/alpha",
          projectRoots: ["/work/alpha", "/work/beta"],
          surfaces: [{
            id: "browser:1",
            projectRoot: "/work/alpha",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            boundSessionIds: ["sess-1"],
            creator: { sessionId: "sess-1" },
          }],
        });
      });

      const stringifyCallsAfterChange = stringifySpy.mock.calls.length;
      expect(stringifyCallsAfterChange).toBe(0);
      await waitFor(() => expect(chatSessions).toHaveBeenCalledTimes(2));
      expect(chatSessions.mock.calls[1]?.[0]?.sidebar?.showArchived).toBe(true);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
