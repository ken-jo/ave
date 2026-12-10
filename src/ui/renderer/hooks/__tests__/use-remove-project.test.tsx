// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRemoveProject } from "../use-remove-project.js";

const APP = "/work/alice-app";
const OTHER = "/work/bob-notes";

function options() {
  const surfaces = [
    { tabId: "t-1", kind: "terminal", root: APP },
    { tabId: "t-2", kind: "page", root: APP },
    { tabId: "t-3", kind: "page", root: OTHER },
  ];
  return {
    surfacesIn: (root: string) => surfaces.filter((surface) => surface.root === root),
    closeSurface: vi.fn<(tabId: string) => void>(),
    forgetProject: vi.fn<(projectRoot: string) => void>(),
    refreshProjects: vi.fn(async () => undefined),
    projectName: (project: { projectName: string }) => project.projectName,
    pushToast: vi.fn(),
    reportError: vi.fn(),
  };
}

describe("useRemoveProject — a project removed elsewhere", () => {
  it("closes this window's surfaces in the folder, forgets it and refetches the list, as a removal from here does", async () => {
    const opts = options();
    const { result } = renderHook(() => useRemoveProject(opts));
    await act(async () => { await result.current.removedElsewhere(APP); });
    expect(opts.closeSurface.mock.calls.map(([tabId]) => tabId)).toEqual(["t-1", "t-2"]);
    expect(opts.forgetProject).toHaveBeenCalledWith(APP);
    expect(opts.refreshProjects).toHaveBeenCalledOnce();
  });

  it("tells the window why its tabs in the folder closed, and says nothing when it had none", async () => {
    const opts = options();
    const { result } = renderHook(() => useRemoveProject(opts));
    await act(async () => { await result.current.removedElsewhere("/work/carol-empty"); });
    expect(opts.pushToast).not.toHaveBeenCalled();
    await act(async () => { await result.current.removedElsewhere(APP); });
    expect(opts.pushToast).toHaveBeenCalledExactlyOnceWith({
      severity: "info",
      message: "alice-app 프로젝트가 이 창 밖에서 제거되어 이 창의 탭을 닫았습니다.",
      ttlMs: 10_000,
    });
  });

  it("drops an open confirmation for that project and keeps one for another", async () => {
    vi.stubGlobal("ave", { workspace: { previewRemoveRoot: vi.fn(async () => ({ ok: true, counts: { streamingSessions: 0, pathGrants: 0, routines: 1, detachableSessions: 0 } })) } });
    try {
      const opts = options();
      const { result } = renderHook(() => useRemoveProject(opts));
      await act(async () => { await result.current.requestRemove({ projectRoot: OTHER, projectName: "bob-notes" }); });
      expect(result.current.prompt?.project.projectRoot).toBe(OTHER);
      await act(async () => { await result.current.removedElsewhere(APP); });
      expect(result.current.prompt?.project.projectRoot).toBe(OTHER);
      await act(async () => { await result.current.removedElsewhere(OTHER); });
      expect(result.current.prompt).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
