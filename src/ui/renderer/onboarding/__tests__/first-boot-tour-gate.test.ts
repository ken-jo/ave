import { describe, expect, it } from "vitest";
import { hasSeenFirstBootTour } from "../first-boot-tour-gate.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../../../shared/tour-contract.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

function hasSettled(scenarios: TourState["scenarios"]): boolean {
  return hasSeenFirstBootTour({ ok: true, stateExists: true, state: { ...DEFAULT_TOUR_STATE, scenarios } });
}

describe("hasSeenFirstBootTour", () => {
  it("recognizes a persisted completion among other scenarios", () => {
    expect(hasSettled({
      [FIRST_BOOT_SCENARIO_ID]: { completedAt: TIMESTAMP },
      "browser-tab-v1": { completedAt: TIMESTAMP },
    })).toBe(true);
  });

  it("recognizes a persisted dismissal without completion", () => {
    expect(hasSettled({ [FIRST_BOOT_SCENARIO_ID]: { dismissedAt: TIMESTAMP } })).toBe(true);
  });

  it("ignores outcomes for other scenarios", () => {
    expect(hasSettled({ "browser-tab-v1": { completedAt: TIMESTAMP, dismissedAt: TIMESTAMP } })).toBe(false);
  });

  it("does not treat a seen timestamp as a settled outcome", () => {
    expect(hasSettled({ [FIRST_BOOT_SCENARIO_ID]: { seenAt: TIMESTAMP } })).toBe(false);
  });

  it("returns false on empty state and failed results", () => {
    expect(hasSettled({})).toBe(false);
    expect(hasSeenFirstBootTour(null)).toBe(false);
    expect(hasSeenFirstBootTour({ ok: false, error: "read-failed", message: "Unable to read tour state" })).toBe(false);
  });
});
