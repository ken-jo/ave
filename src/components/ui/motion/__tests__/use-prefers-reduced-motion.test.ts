// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { createRequire } from "node:module";
import { usePrefersReducedMotion } from "../use-prefers-reduced-motion.js";

const originalMatchMedia = window.matchMedia;

/** A controllable `(prefers-reduced-motion: reduce)` query. */
function Preference() {
  return String(usePrefersReducedMotion());
}

function stubReducedMotion(initial: boolean) {
  let matches = initial;
  let listener: (() => void) | null = null;
  const removeEventListener = vi.fn(() => { listener = null; });
  const addEventListener = vi.fn((_type: string, cb: EventListenerOrEventListenerObject) => {
    listener = () => (typeof cb === "function" ? cb({} as Event) : cb.handleEvent({} as Event));
  });
  const matchMedia = vi.fn((query: string) => ({
    get matches() { return matches && query.includes("prefers-reduced-motion: reduce"); },
    media: query,
    addEventListener,
    removeEventListener,
    dispatchEvent: () => false,
  }));
  window.matchMedia = matchMedia as unknown as typeof window.matchMedia;
  return {
    flip(next: boolean) { matches = next; listener?.(); },
    matchMedia,
    addEventListener,
    removeEventListener,
  };
}

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

describe("usePrefersReducedMotion", () => {
  it("reads the preference at mount", () => {
    stubReducedMotion(true);
    const { result } = renderHook(() => usePrefersReducedMotion());
    expect(result.current).toBe(true);
  });

  it("follows the OS toggle while mounted and unsubscribes on unmount", () => {
    const query = stubReducedMotion(false);
    const { result, unmount } = renderHook(() => usePrefersReducedMotion());
    expect(result.current).toBe(false);

    act(() => query.flip(true));
    expect(result.current).toBe(true);

    act(() => query.flip(false));
    expect(result.current).toBe(false);

    unmount();
    expect(query.removeEventListener).toHaveBeenCalledTimes(1);
  });

  it("shares a single listener until the last consumer leaves and reads afresh on remount", () => {
    const query = stubReducedMotion(false);
    const first = renderHook(() => usePrefersReducedMotion());
    const second = renderHook(() => usePrefersReducedMotion());
    expect(query.matchMedia).toHaveBeenCalledTimes(1);
    expect(query.addEventListener).toHaveBeenCalledTimes(1);

    act(() => query.flip(true));
    expect(first.result.current).toBe(true);
    expect(second.result.current).toBe(true);
    first.unmount();
    expect(query.removeEventListener).not.toHaveBeenCalled();
    act(() => query.flip(false));
    expect(second.result.current).toBe(false);
    second.unmount();
    expect(query.removeEventListener).toHaveBeenCalledTimes(1);
    expect(query.removeEventListener).toHaveBeenCalledWith("change", query.addEventListener.mock.calls[0]?.[1]);

    const next = stubReducedMotion(true);
    const third = renderHook(() => usePrefersReducedMotion());
    expect(third.result.current).toBe(true);
    expect(next.addEventListener).toHaveBeenCalledTimes(1);
  });

  it("uses the server snapshot without touching the window", () => {
    const { renderToStaticMarkup } = createRequire(import.meta.url)("react-dom/server") as typeof import("react-dom/server");
    const query = stubReducedMotion(true);
    expect(renderToStaticMarkup(createElement(Preference))).toBe("false");
    expect(query.matchMedia).not.toHaveBeenCalled();
  });

  it("is false where matchMedia is absent", () => {
    window.matchMedia = undefined as unknown as typeof window.matchMedia;
    const { result } = renderHook(() => usePrefersReducedMotion());
    expect(result.current).toBe(false);
  });
});
