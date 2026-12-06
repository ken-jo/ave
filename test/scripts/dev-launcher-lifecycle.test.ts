import { describe, expect, it } from "vitest";
import { devRunnerExitCode } from "../../scripts/lib/dev-relaunch-policy.mjs";

describe("devRunnerExitCode", () => {
  it("fails the launcher when the app fails, and passes a clean quit", () => {
    expect(devRunnerExitCode(0, null)).toBe(0);
    expect(devRunnerExitCode(1, null)).toBe(1);
    expect(devRunnerExitCode(3, null)).toBe(3);
    expect(devRunnerExitCode(null, "SIGSEGV")).toBe(1);
  });
});
