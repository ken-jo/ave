import { describe, expect, it } from "vitest";
import { hasSeenFirstBootTour } from "../first-boot-tour-gate.js";
import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";

describe("hasSeenFirstBootTour", () => {
  it("uses the host's settlement flag on success", () => {
    const result = { ok: true as const, stateExists: true, state: DEFAULT_TOUR_STATE };
    expect(hasSeenFirstBootTour({ ...result, settled: true })).toBe(true);
    expect(hasSeenFirstBootTour({ ...result, settled: false })).toBe(false);
  });

  it("honors known settlement even when importing the state failed", () => {
    const result = { ok: false as const, error: "read-failed", message: "Unable to read tour state" };
    expect(hasSeenFirstBootTour({ ...result, settled: true })).toBe(true);
    expect(hasSeenFirstBootTour({ ...result, settled: false })).toBe(false);
    expect(hasSeenFirstBootTour(null)).toBe(false);
  });
});
