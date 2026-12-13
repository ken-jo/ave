// The tour shows each step's key as a platform badge (keyHint), so its copy must not spell a Mac-only key that Windows and Linux users don't have.
import { describe, expect, it } from "vitest";
import { en } from "../../../../i18n/messages/en.js";
import { ko } from "../../../../i18n/messages/ko.js";

const MAC_ONLY_KEY = /[⌘⌥⌃]/u;

describe("default tour copy", () => {
  it.each([["en", en], ["ko", ko]] as const)("names no Mac-only modifier in %s", (_locale, catalog) => {
    const offending = Object.entries(catalog)
      .filter(([key, value]) => key.startsWith("defaultTourScenarios.") && MAC_ONLY_KEY.test(value))
      .map(([key]) => key);
    expect(offending).toEqual([]);
  });
});

describe("default tour key badges", () => {
  it("gives every step whose copy points at a key badge that badge", async () => {
    const { DEFAULT_TOUR_SCENARIOS } = await import("../default-tour-scenarios.js");
    const steps = Object.values(DEFAULT_TOUR_SCENARIOS).flatMap((scenario) => scenario.steps);
    const pointing = steps.filter((step) => /shown below|아래 표시된 단축키/u.test(step.body));
    expect(pointing.length).toBeGreaterThan(0);
    for (const step of pointing) expect(step.keyHint?.length ?? 0, step.title).toBeGreaterThan(0);
  });
});
