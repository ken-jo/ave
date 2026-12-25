/** The risk an ungraded card shows: a forced floor card never reads low, and the protected-path and critical-delete floors
 * never read below high (lead decision). Display only; nothing decides on it. */
import { describe, expect, it } from "vitest";
import { approvalCardRuleVerdict } from "../approval-memory-skip.js";

const low = { level: "low" as const, reason: "proven read" };

describe("approvalCardRuleVerdict", () => {
  it("leaves an unforced card at the rule classifier's grade", () => {
    expect(approvalCardRuleVerdict(low, false, "protected-path").level).toBe("low");
  });
  it.each(["protected-path", "critical-delete"] as const)("keeps a %s floor card at least high", (floor) => {
    expect(approvalCardRuleVerdict(low, true, floor).level).toBe("high");
    expect(approvalCardRuleVerdict({ level: "high", reason: "x" }, true, floor)).toEqual({ level: "high", reason: "x" });
  });
  it.each([["protected-path", "high"], ["critical-delete", "high"], ["project-escape", "medium"], ["other-principal", "medium"]] as const)(
    "grades a missing-isolation card by the %s floor it hides: %s", (hidden, level) => {
      expect(approvalCardRuleVerdict(low, true, "sandbox-unavailable", hidden).level).toBe(level);
      expect(approvalCardRuleVerdict(low, false, "sandbox-unavailable", hidden).level).toBe("low");
    });
  it("accepts only a known floor code", () => {
    // @ts-expect-error a misspelled or renamed floor code is a compile error, not a silent medium
    expect(approvalCardRuleVerdict(low, true, "protected-paths").level).toBe("medium");
  });
  it.each(["project-escape", "other-principal", "sandbox-unavailable", undefined] as const)("keeps other forced cards (%s) at least medium", (floor) => {
    expect(approvalCardRuleVerdict(low, true, floor).level).toBe("medium");
  });
});
