/** The risk an ungraded card shows: a forced floor card never reads low, and the protected-path and critical-delete floors
 * never read below high (lead decision). Display only; nothing decides on it. */
import { describe, expect, it } from "vitest";
import { approvalCardRuleVerdict } from "../approval-memory-skip.js";

const low = { level: "low" as const, reason: "proven read" };

describe("approvalCardRuleVerdict", () => {
  it("leaves an unforced card at the rule classifier's grade", () => {
    expect(approvalCardRuleVerdict(low, false, "protected-path").level).toBe("low");
  });
  it.each(["protected-path", "critical-delete"])("keeps a %s floor card at least high", (floor) => {
    expect(approvalCardRuleVerdict(low, true, floor).level).toBe("high");
    expect(approvalCardRuleVerdict({ level: "high", reason: "x" }, true, floor)).toEqual({ level: "high", reason: "x" });
  });
  it.each(["project-escape", "other-principal", "sandbox-unavailable", undefined])("keeps other forced cards (%s) at least medium", (floor) => {
    expect(approvalCardRuleVerdict(low, true, floor).level).toBe("medium");
  });
});
