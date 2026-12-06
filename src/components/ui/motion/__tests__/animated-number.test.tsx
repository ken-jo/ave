// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimatedNumber, CountSwap, useAnimatedNumber } from "../animated-number.js";
import { installWaapi, stubReducedMotion } from "./waapi-stub.js";

let frames: FrameRequestCallback[] = [];
const runFrame = (now: number) => act(() => {
  const queued = frames;
  frames = [];
  for (const frame of queued) frame(now);
});

beforeEach(() => {
  document.documentElement.dataset.motion = "ready";
  stubReducedMotion(false);
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe("useAnimatedNumber", () => {
  it("shows the first value at once", () => {
    const { result } = renderHook(() => useAnimatedNumber(42));
    expect(result.current).toBe("42");
    expect(frames).toHaveLength(0);
  });

  it("tweens to a new value on the standard curve without overshooting, and lands exactly", () => {
    const { result, rerender } = renderHook(({ v }) => useAnimatedNumber(v), { initialProps: { v: 0 } });
    rerender({ v: 100 });
    runFrame(0);
    const seen: number[] = [];
    for (let t = 32; t <= 320; t += 32) {
      runFrame(t);
      seen.push(Number(result.current));
    }
    expect(seen.every((n) => n >= 0 && n <= 100)).toBe(true);
    expect(seen.at(-1)).toBe(100);
    expect(seen[0]).toBeGreaterThan(0);
  });

  it("retargets from the shown value when a new value lands mid-tween", () => {
    const { result, rerender } = renderHook(({ v }) => useAnimatedNumber(v), { initialProps: { v: 0 } });
    rerender({ v: 100 });
    runFrame(0);
    runFrame(80);
    const mid = Number(result.current);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(100);
    rerender({ v: 10 });
    runFrame(1000);
    runFrame(1016);
    const first = Number(result.current);
    expect(first).toBeLessThanOrEqual(mid);
    runFrame(2000);
    expect(result.current).toBe("10");
  });

  it("shows a new value at once under reduced motion", () => {
    stubReducedMotion(true);
    const { result, rerender } = renderHook(({ v }) => useAnimatedNumber(v), { initialProps: { v: 1 } });
    rerender({ v: 9 });
    expect(result.current).toBe("9");
  });

  it("gives assistive technology only the final value", () => {
    const view = render(<AnimatedNumber value={0} />);
    view.rerender(<AnimatedNumber value={50} />);
    runFrame(0);
    runFrame(60);
    const [digits, final] = [...view.container.querySelectorAll("span > span")];
    expect(digits).toHaveAttribute("aria-hidden", "true");
    expect(final).toHaveClass("sr-only");
    expect(final).toHaveTextContent("50");
  });
});

describe("CountSwap", () => {
  it("swaps the digits with the old group leaving the way the count moved", async () => {
    const waapi = installWaapi();
    try {
      const view = render(<CountSwap value={3} />);
      expect(waapi.calls).toHaveLength(0);
      view.rerender(<CountSwap value={4} />);
      const [enter, exit] = waapi.calls;
      expect(enter?.keyframes[0]?.transform).toBe("translateY(40%)");
      expect(exit?.keyframes.at(-1)?.transform).toBe("translateY(-40%)");
      expect(screen.getByText("4", { selector: ".sr-only" })).toBeInTheDocument();
      await act(async () => {
        exit?.finish();
        await exit?.finished;
      });
      expect(view.container.querySelector("[data-motion-exiting]")).toBeNull();
      view.rerender(<CountSwap value={2} />);
      expect(waapi.calls[2]?.keyframes[0]?.transform).toBe("translateY(-40%)");
    } finally {
      waapi.restore();
    }
  });

  it("swaps at once under reduced motion", () => {
    stubReducedMotion(true);
    const waapi = installWaapi();
    try {
      const view = render(<CountSwap value={1} />);
      view.rerender(<CountSwap value={2} />);
      expect(waapi.calls).toHaveLength(0);
      expect(view.container.querySelector("[data-motion-exiting]")).toBeNull();
    } finally {
      waapi.restore();
    }
  });
});
