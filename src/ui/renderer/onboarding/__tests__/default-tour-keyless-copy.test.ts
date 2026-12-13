// A person who cleared a step's binding sees no key badge, so that step's copy must not point at one.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/use-shortcuts.js", () => ({ shortcutHint: () => null }));

describe("default tour copy without key bindings", () => {
  it("uses the keyless copy for every step that would point at a badge", async () => {
    const { DEFAULT_TOUR_SCENARIOS } = await import("../default-tour-scenarios.js");
    const bodies = Object.values(DEFAULT_TOUR_SCENARIOS).flatMap((scenario) => scenario.steps.map((step) => step.body));
    expect(bodies.filter((body) => /shown below|아래 표시된 단축키/u.test(body))).toEqual([]);
  });
});
