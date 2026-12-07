// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFocusOnce } from "../use-focus-once.js";

afterEach(() => vi.useRealTimers());

describe("useFocusOnce", () => {
  it("focuses once per request, and a remount after the request was carried out does not focus again", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const focus = vi.fn();
    const request = {};
    const first = renderHook(({ at }: { at: object | null }) => useFocusOnce(at, focus), { initialProps: { at: null as object | null } });
    vi.runAllTimers();
    expect(focus).not.toHaveBeenCalled();
    first.rerender({ at: request });
    vi.runAllTimers();
    expect(focus).toHaveBeenCalledTimes(1);
    first.unmount();
    // The view remounts (a split, a maximise) with the same request still in its context.
    renderHook(() => useFocusOnce(request, focus));
    vi.runAllTimers();
    expect(focus).toHaveBeenCalledTimes(1);
    // A new request is carried out.
    const second = renderHook(() => useFocusOnce({}, focus));
    vi.runAllTimers();
    expect(focus).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  it("keeps a request cancelled before its frame for the next mount", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const focus = vi.fn();
    const request = {};
    renderHook(() => useFocusOnce(request, focus)).unmount();
    vi.runAllTimers();
    expect(focus).not.toHaveBeenCalled();
    renderHook(() => useFocusOnce(request, focus));
    vi.runAllTimers();
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
