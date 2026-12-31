// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { placeProjectRootsOnWindows } from "../../../../__tests__/support/windows-project-roots.js";
import type { AveApi } from "../../types.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import { useProjectSelection } from "../use-project-selection.js";

const DEFAULT: ProjectIdentity = { projectRoot: "/home/u/.ave/workspace", projectName: "workspace", isDefault: true };
const ALPHA: ProjectIdentity = { projectRoot: "/work/alpha", projectName: "alpha" };
const BETA: ProjectIdentity = { projectRoot: "C:\\Work\\Beta", projectName: "Beta" };
const PROJECTS = [DEFAULT, ALPHA, BETA];

function makeApi(system: Record<string, unknown> = {}): { api: AveApi; update: ReturnType<typeof vi.fn> } {
  const update = vi.fn(async () => ({ ok: true }) as never);
  const api = {
    getSettings: vi.fn(async () => ({ system }) as never),
    updateSettings: update,
  } as unknown as AveApi;
  return { api, update };
}

afterEach(() => vi.restoreAllMocks());

describe("useProjectSelection", () => {
  it("is unknown until both the settings and the project list have loaded", async () => {
    const { api } = makeApi({ projectSelection: { kind: "root", root: ALPHA.projectRoot } });
    const { result, rerender } = renderHook(({ projects }) => useProjectSelection(api, projects), { initialProps: { projects: [] as ProjectIdentity[] } });
    expect(result.current.selection).toBeUndefined();
    expect(result.current.selectedProject).toBeUndefined();
    rerender({ projects: PROJECTS });
    await waitFor(() => expect(result.current.selectedProject).toEqual(ALPHA));
    expect(result.current.selection).toEqual({ kind: "root", root: ALPHA.projectRoot });
  });

  it("starts in the 기본 프로젝트 when nothing was chosen, without writing a choice", async () => {
    const { api, update } = makeApi();
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    await waitFor(() => expect(result.current.selectedProject).toEqual(DEFAULT));
    expect(update).not.toHaveBeenCalled();
  });

  it("falls back to the 기본 프로젝트 when the saved project is no longer open, and saves the correction", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { api, update } = makeApi({ projectSelection: { kind: "root", root: "/work/removed" } });
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    await waitFor(() => expect(result.current.selectedProject).toEqual(DEFAULT));
    expect(update).toHaveBeenCalledWith({ system: { projectSelection: { kind: "root", root: DEFAULT.projectRoot } } });
    expect(warn).toHaveBeenCalledWith("[project-selection] the saved project is no longer open; starting in the 기본 프로젝트");
  });

  it("keeps the all-projects view, which names no project", async () => {
    const { api } = makeApi({ projectSelection: { kind: "all" } });
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    await waitFor(() => expect(result.current.selection).toEqual({ kind: "all" }));
    expect(result.current.selectedProject).toBeUndefined();
  });

  it("moves a chosen project to the front of the recent list by root identity, capped at ten", async () => {
    const older = Array.from({ length: 10 }, (_, index) => `/work/p${index}`);
    const { api, update } = makeApi({ recentProjectRoots: ["c:/work/beta", ...older] });
    // Every remembered project is still open, so none of them is pruned.
    const projects = [...PROJECTS, ...older.map((projectRoot) => ({ projectRoot, projectName: projectRoot.slice(6) }))];
    const { result } = renderHook(() => useProjectSelection(api, projects));
    await waitFor(() => expect(result.current.selectedProject).toEqual(DEFAULT));
    act(() => result.current.selectRoot(BETA.projectRoot));
    expect(result.current.selectedProject).toEqual(BETA);
    expect(result.current.recentProjectRoots).toEqual([BETA.projectRoot, ...older.slice(0, 9)]);
    expect(update).toHaveBeenLastCalledWith({ system: {
      projectSelection: { kind: "root", root: BETA.projectRoot },
      recentProjectRoots: [BETA.projectRoot, ...older.slice(0, 9)],
    } });
    act(() => result.current.selectAll());
    expect(result.current.selection).toEqual({ kind: "all" });
    expect(update).toHaveBeenLastCalledWith({ system: { projectSelection: { kind: "all" } } });
  });

  it("opens and folds all-projects groups by root identity, and saves the open ones", async () => {
    placeProjectRootsOnWindows();
    const { api, update } = makeApi({ projectSelection: { kind: "all" }, expandedProjectRoots: ["c:/work/beta"] });
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    await waitFor(() => expect(result.current.selection).toEqual({ kind: "all" }));
    expect(result.current.isProjectExpanded(BETA.projectRoot)).toBe(true);
    expect(result.current.isProjectExpanded(ALPHA.projectRoot)).toBe(false);
    act(() => result.current.setProjectExpanded(ALPHA.projectRoot, true));
    expect(result.current.isProjectExpanded(ALPHA.projectRoot)).toBe(true);
    expect(update).toHaveBeenLastCalledWith({ system: { expandedProjectRoots: ["c:/work/beta", ALPHA.projectRoot] } });
    act(() => result.current.setProjectExpanded(BETA.projectRoot, false));
    expect(result.current.isProjectExpanded(BETA.projectRoot)).toBe(false);
    expect(update).toHaveBeenLastCalledWith({ system: { expandedProjectRoots: [ALPHA.projectRoot] } });
    update.mockClear();
    act(() => result.current.setProjectExpanded(ALPHA.projectRoot, true));
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps only open projects in the open groups and the recent list, and saves the pruned lists once", async () => {
    const { api, update } = makeApi({
      recentProjectRoots: ["/work/gone", ALPHA.projectRoot],
      expandedProjectRoots: [ALPHA.projectRoot, "/work/gone"],
    });
    const { result, rerender } = renderHook(({ projects }) => useProjectSelection(api, projects), { initialProps: { projects: PROJECTS } });
    await waitFor(() => expect(result.current.recentProjectRoots).toEqual([ALPHA.projectRoot]));
    expect(result.current.isProjectExpanded("/work/gone")).toBe(false);
    expect(result.current.isProjectExpanded(ALPHA.projectRoot)).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ system: { recentProjectRoots: [ALPHA.projectRoot], expandedProjectRoots: [ALPHA.projectRoot] } });

    // A project removed later is dropped the same way.
    rerender({ projects: [DEFAULT, BETA] });
    await waitFor(() => expect(result.current.recentProjectRoots).toEqual([]));
    expect(update).toHaveBeenLastCalledWith({ system: { recentProjectRoots: [], expandedProjectRoots: [] } });
  });

  it("refuses to select a root that is not an open project", async () => {
    const { api } = makeApi();
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    await waitFor(() => expect(result.current.selectedProject).toEqual(DEFAULT));
    expect(() => result.current.selectRoot("/nowhere")).toThrow("project-not-open");
  });

  it("tells when each home was last left: unknown until the settings load, null on the first visit, then the saved moment", async () => {
    const { api, update } = makeApi({ homeSeenAtByProject: { "/work/alpha": "2026-12-07T01:00:00.000Z" }, homeSeenAtAll: "2026-12-06T01:00:00.000Z" });
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    expect(result.current.homeSeenAt(ALPHA.projectRoot)).toBeUndefined();
    await waitFor(() => expect(result.current.homeSeenAt(ALPHA.projectRoot)).toBe("2026-12-07T01:00:00.000Z"));
    expect(result.current.homeSeenAt("/work/alpha/")).toBe("2026-12-07T01:00:00.000Z");
    expect(result.current.homeSeenAt(BETA.projectRoot)).toBeNull();
    expect(result.current.homeSeenAt(undefined)).toBe("2026-12-06T01:00:00.000Z");

    act(() => result.current.recordHomeSeen(BETA.projectRoot, "2026-12-07T02:00:00.000Z"));
    expect(update).toHaveBeenLastCalledWith({ system: { homeSeenAtByProject: {
      "/work/alpha": "2026-12-07T01:00:00.000Z", "c:/work/beta": "2026-12-07T02:00:00.000Z",
    } } });
    act(() => result.current.recordHomeSeen(undefined, "2026-12-07T03:00:00.000Z"));
    expect(update).toHaveBeenLastCalledWith({ system: { homeSeenAtAll: "2026-12-07T03:00:00.000Z" } });
    expect(result.current.homeSeenAt(undefined)).toBe("2026-12-07T03:00:00.000Z");

    // A removed project leaves no last visit behind.
    act(() => result.current.forgetProject(ALPHA.projectRoot));
    expect(update).toHaveBeenLastCalledWith({ system: expect.objectContaining({ homeSeenAtByProject: { "c:/work/beta": "2026-12-07T02:00:00.000Z" } }) });
    expect(result.current.homeSeenAt(ALPHA.projectRoot)).toBeNull();
  });

  it("says the record is unreadable when the settings read fails, and writes no visit over it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const update = vi.fn(async () => ({ ok: true }) as never);
    const api = { getSettings: vi.fn(async () => { throw new Error("settings-read-failed"); }), updateSettings: update } as unknown as AveApi;
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    expect(result.current.homeSeenUnreadable).toBe(false);
    await waitFor(() => expect(result.current.homeSeenUnreadable).toBe(true));
    expect(result.current.homeSeenAt(ALPHA.projectRoot)).toBeUndefined();
    act(() => result.current.recordHomeSeen(ALPHA.projectRoot, "2026-12-07T02:00:00.000Z"));
    act(() => result.current.recordHomeSeen(undefined, "2026-12-07T02:00:00.000Z"));
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ system: expect.objectContaining({ homeSeenAtByProject: expect.anything() }) }));
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ system: expect.objectContaining({ homeSeenAtAll: expect.anything() }) }));
  });

  it("merges a visit recorded before the settings arrive into the saved map rather than writing over it", async () => {
    let release: (value: unknown) => void = () => undefined;
    const update = vi.fn(async () => ({ ok: true }) as never);
    const api = {
      getSettings: vi.fn(() => new Promise((resolve) => { release = resolve; })),
      updateSettings: update,
    } as unknown as AveApi;
    const { result } = renderHook(() => useProjectSelection(api, PROJECTS));
    act(() => result.current.recordHomeSeen(BETA.projectRoot, "2026-12-07T02:00:00.000Z"));
    expect(update).not.toHaveBeenCalled();
    await act(async () => { release({ system: { homeSeenAtByProject: { "/work/alpha": "2026-12-07T01:00:00.000Z" } } }); });
    expect(update).toHaveBeenCalledWith({ system: { homeSeenAtByProject: {
      "/work/alpha": "2026-12-07T01:00:00.000Z", "c:/work/beta": "2026-12-07T02:00:00.000Z",
    } } });
  });
});
