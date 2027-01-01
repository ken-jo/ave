// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { placeWindowsProjectRoots } from "../../../../__tests__/support/windows-project-roots.js";
import type { AveApi } from "../../types.js";
import { useProjectPreferences } from "../use-project-preferences.js";

const ROOT_A = "C:\\Users\\example\\workspace\\ave-project\\alpha";
const ROOT_B = "C:\\Users\\example\\workspace\\ave-project\\beta";

function makeApi(seed?: string[]): { api: AveApi; update: ReturnType<typeof vi.fn>; broadcast: (settings: unknown) => void } {
  const update = vi.fn(async () => ({ ok: true }) as never);
  const listeners = new Set<(settings: never) => void>();
  const api = {
    getSettings: vi.fn(async () => ({ system: { pinnedProjectRoots: seed } }) as never),
    updateSettings: update,
    onSettingsUpdated: vi.fn((handler: (settings: never) => void) => {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    }),
  } as unknown as AveApi;
  return { api, update, broadcast: (settings) => { for (const listener of listeners) listener(settings as never); } };
}

describe("useProjectPreferences", () => {
  it("follows settings written elsewhere, so the next toggle does not undo them", async () => {
    const { api, update, broadcast } = makeApi([]);
    const { result, unmount } = renderHook(() => useProjectPreferences(api));
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    // The app-control API pinned ROOT_A; main broadcast the snapshot.
    act(() => broadcast({ system: { pinnedProjectRoots: [ROOT_A] } }));
    expect(result.current.isProjectPinned(ROOT_A)).toBe(true);

    act(() => result.current.toggleProjectPin(ROOT_B));
    expect(update).toHaveBeenLastCalledWith({ system: { pinnedProjectRoots: [ROOT_A, ROOT_B] } });

    unmount();
    expect(() => broadcast({ system: { pinnedProjectRoots: [] } })).not.toThrow();
  });

  it("defaults to no pinned projects before the settings seed lands", () => {
    const { api } = makeApi(undefined);
    const { result } = renderHook(() => useProjectPreferences(api));
    expect(result.current.pinnedProjectRoots).toEqual([]);
    expect(result.current.isProjectPinned(ROOT_A)).toBe(false);
  });

  it("seeds the persisted pinned roots from settings on mount", async () => {
    const { api } = makeApi([ROOT_A]);
    const { result } = renderHook(() => useProjectPreferences(api));
    await waitFor(() => expect(result.current.isProjectPinned(ROOT_A)).toBe(true));
    expect(result.current.isProjectPinned(ROOT_B)).toBe(false);
  });

  it("isProjectPinned is root-equality aware (case/slash-insensitive) and false for undefined", async () => {
    placeWindowsProjectRoots();
    const { api } = makeApi([ROOT_A]);
    const { result } = renderHook(() => useProjectPreferences(api));
    await waitFor(() => expect(result.current.pinnedProjectRoots).toEqual([ROOT_A]));
    expect(result.current.isProjectPinned(ROOT_A.toUpperCase())).toBe(true);
    expect(result.current.isProjectPinned(undefined)).toBe(false);
  });

  it("toggleProjectPin pins an unpinned root and persists the full list", async () => {
    const { api, update } = makeApi([]);
    const { result } = renderHook(() => useProjectPreferences(api));
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());

    act(() => result.current.toggleProjectPin(ROOT_A));

    expect(result.current.isProjectPinned(ROOT_A)).toBe(true);
    expect(update).toHaveBeenCalledWith({ system: { pinnedProjectRoots: [ROOT_A] } });
  });

  it("toggleProjectPin unpins an already-pinned root", async () => {
    const { api, update } = makeApi([ROOT_A, ROOT_B]);
    const { result } = renderHook(() => useProjectPreferences(api));
    await waitFor(() => expect(result.current.isProjectPinned(ROOT_A)).toBe(true));

    act(() => result.current.toggleProjectPin(ROOT_A));

    expect(result.current.isProjectPinned(ROOT_A)).toBe(false);
    expect(result.current.isProjectPinned(ROOT_B)).toBe(true);
    expect(update).toHaveBeenCalledWith({ system: { pinnedProjectRoots: [ROOT_B] } });
  });
});
