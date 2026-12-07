// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectIdentity } from "../../../../../shared/project-identity.js";
import { useAwaySince, type HomeScope, type HomeSeenAt } from "../use-away-since.js";

const SHOP: ProjectIdentity = { projectRoot: "/work/shop", projectName: "shop" };
const INFRA: ProjectIdentity = { projectRoot: "/work/infra", projectName: "infra" };

function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => setVisibility("visible"));

describe("useAwaySince", () => {
  it("is unknown until the record loads, then keeps the moment it opened with while the home is shown", () => {
    let stored: Record<string, string | null | undefined> = { "/work/shop": undefined };
    const seenAt: HomeSeenAt = (root) => stored[root ?? "all"];
    const record = vi.fn((root: string | undefined, at: string) => { stored = { ...stored, [root ?? "all"]: at }; });
    let clock = new Date("2026-12-07T05:00:00.000Z");
    const { result, rerender } = renderHook(({ scope }: { scope: HomeScope }) => useAwaySince(scope, seenAt, record, () => clock), {
      initialProps: { scope: { kind: "root", project: SHOP } as HomeScope },
    });
    expect(result.current).toBeUndefined();
    stored = { "/work/shop": "2026-12-06T09:00:00.000Z" };
    rerender({ scope: { kind: "root", project: SHOP } });
    expect(result.current).toBe("2026-12-06T09:00:00.000Z");

    // Hidden: the home was left now; shown again: the span starts from when it was hidden.
    clock = new Date("2026-12-07T06:00:00.000Z");
    act(() => setVisibility("hidden"));
    expect(record).toHaveBeenLastCalledWith("/work/shop", "2026-12-07T06:00:00.000Z");
    expect(result.current).toBe("2026-12-06T09:00:00.000Z");
    act(() => setVisibility("visible"));
    expect(result.current).toBe("2026-12-07T06:00:00.000Z");

    // Switching to another project leaves this one's home: its moment is written, and the other home opens with its own.
    clock = new Date("2026-12-07T07:00:00.000Z");
    stored = { ...stored, "/work/infra": null };
    rerender({ scope: { kind: "root", project: INFRA } });
    expect(record).toHaveBeenLastCalledWith("/work/shop", "2026-12-07T07:00:00.000Z");
    expect(result.current).toBeNull();
  });

  it("writes the moment the home closes, and nothing for a home whose last visit was never known", () => {
    const record = vi.fn();
    const known = renderHook(() => useAwaySince({ kind: "all" }, () => null, record, () => new Date("2026-12-07T08:00:00.000Z")));
    expect(known.result.current).toBeNull();
    known.unmount();
    expect(record).toHaveBeenCalledWith(undefined, "2026-12-07T08:00:00.000Z");

    record.mockClear();
    const unknown = renderHook(() => useAwaySince({ kind: "root", project: SHOP }, () => undefined, record, () => new Date()));
    act(() => setVisibility("hidden"));
    unknown.unmount();
    expect(record).not.toHaveBeenCalled();
  });

  it("says nothing and writes nothing before the window's project is known", () => {
    const record = vi.fn();
    const { result, unmount } = renderHook(() => useAwaySince(undefined, () => "2026-12-06T09:00:00.000Z", record, () => new Date()));
    expect(result.current).toBeUndefined();
    unmount();
    expect(record).not.toHaveBeenCalled();
  });
});
