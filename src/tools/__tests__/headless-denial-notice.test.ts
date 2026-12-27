import { describe, expect, it } from "vitest";
import { t } from "../../i18n/index.js";
import type { PermissionDecisionRequest } from "../../permissions/decision-pipeline.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection } from "../../permissions/host-shell-execution-plan.js";
import { unansweredNotice, unansweredRefusal } from "../headless-denial-notice.js";

const refusedFor = (floor: NonNullable<PermissionDecisionRequest["floor"]>) => ({ pipelineRequest: {
  tool: { name: "bash", source: "builtin", category: "shell" }, subject: { kind: "shell", value: "make" }, paths: [],
  effect: { kind: "shell", outsideProject: false, protectedPath: false, insideProject: false }, mode: "allow", headless: true, floor,
} as unknown as PermissionDecisionRequest });

describe("what a refusal without an approver says", () => {
  it("tells the model the cause and that the turn goes on", () => {
    const text = unansweredRefusal("Nobody can approve this request; do not retry.", refusedFor({ code: "protected-path", reason: "Writes the protected file .git/config" }));
    expect(text).toContain("do not retry");
    expect(text).toContain("Writes the protected file .git/config");
    expect(text).toContain("The turn goes on");
  });

  it("names the missing isolation tool to the person, and what can be installed or switched", () => {
    const plan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "linux", requestedSandbox: true,
      activeCapability: { kind: "none", confidence: "verified", platform: "linux", reason: "not installed", confines: { filesystem: false, process: false, network: false } },
      unavailableCauses: ["missing-bwrap"],
    }));
    const text = unansweredNotice("bash", "builtin", refusedFor({ code: "sandbox-unavailable", reason: "x" }), plan);
    expect(text).toContain("bubblewrap (bwrap)");
    expect(text).toContain(t("be_executor.unansweredIsolationSwitch"));
  });

  it("names the cause to the person for every other floor", () => {
    for (const code of ["protected-path", "critical-delete", "project-escape", "other-principal", "shell-analysis-limit"] as const) {
      expect(unansweredNotice("bash", "builtin", refusedFor({ code, reason: "the reason" }), undefined)).toContain(t(`be_executor.unanswered.${code}`, { reason: "the reason" }));
    }
  });
});
