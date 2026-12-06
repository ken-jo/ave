import { describe, expect, it } from "vitest";
import { MOTION_EASE, MOTION_MS, timing } from "../motion-tokens.js";

describe("timing", () => {
  it("builds options from the token table, with no fill left behind", () => {
    expect(timing("base", "spring", false)).toEqual({ duration: MOTION_MS.base, easing: MOTION_EASE.spring, delay: 0, fill: "none" });
  });

  it("clamps a stagger to four steps", () => {
    expect(timing("fast", "enter", false, { stagger: 9 }).delay).toBe(4 * MOTION_MS.stagger);
  });

  it("is zero-length under reduced motion", () => {
    expect(timing("slow", "standard", true)).toEqual({ duration: 0, fill: "none" });
  });
});
