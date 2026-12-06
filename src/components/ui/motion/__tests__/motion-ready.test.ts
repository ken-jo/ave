// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMotionReady, markMotionReady, scheduleMotionReady } from "../motion-ready.js";

// jsdom has no Web Animations, so the document's animation list and the CSSAnimation class are stood in for.
class FakeCssAnimation {
  cancelled = false;
  constructor(private readonly iterations: number) {}
  get effect() {
    return { getTiming: () => ({ iterations: this.iterations }) };
  }
  cancel() {
    this.cancelled = true;
  }
}

let live: FakeCssAnimation[] = [];
let startedByGate: FakeCssAnimation[] = [];

beforeEach(() => {
  delete document.documentElement.dataset.motion;
  live = [];
  startedByGate = [];
  vi.stubGlobal("CSSAnimation", FakeCssAnimation);
  // The gate's own attribute change is what starts the gated enter animations.
  Object.defineProperty(document, "getAnimations", {
    configurable: true,
    value: () => (document.documentElement.dataset.motion === "ready" ? [...live, ...startedByGate] : [...live]),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (document as { getAnimations?: unknown }).getAnimations;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

describe("motion ready gate", () => {
  it("cancels only the finite enter animations that the gate itself starts", () => {
    const loop = new FakeCssAnimation(Number.POSITIVE_INFINITY);
    const alreadyRunning = new FakeCssAnimation(1);
    live = [alreadyRunning];
    const replayedEnter = new FakeCssAnimation(1);
    const startedLoop = new FakeCssAnimation(Number.POSITIVE_INFINITY);
    startedByGate = [replayedEnter, startedLoop];
    expect(isMotionReady()).toBe(false);
    markMotionReady();
    expect(isMotionReady()).toBe(true);
    expect(replayedEnter.cancelled).toBe(true);
    expect(startedLoop.cancelled).toBe(false);
    expect(alreadyRunning.cancelled).toBe(false);
    expect(loop.cancelled).toBe(false);
  });

  it("opens two frames after it is scheduled in a visible window", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    scheduleMotionReady(window);
    frames.shift()?.(0);
    expect(isMotionReady()).toBe(false);
    frames.shift()?.(16);
    expect(isMotionReady()).toBe(true);
  });

  it("opens at once in a hidden window, which paints no frames to wait for", () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    scheduleMotionReady(window);
    vi.runOnlyPendingTimers();
    expect(isMotionReady()).toBe(true);
  });

  it("does not open after it is cancelled", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const cancel = scheduleMotionReady(window);
    frames.shift()?.(0);
    cancel();
    frames.shift()?.(16);
    expect(isMotionReady()).toBe(false);
  });
});
