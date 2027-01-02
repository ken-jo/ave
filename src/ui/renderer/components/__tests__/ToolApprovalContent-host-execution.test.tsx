// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import { loadAllLocaleMessages } from "../../../../i18n/messages/index.js";
import { SHELL_ANALYSIS_LIMIT_REASON } from "../../../../permissions/decision-pipeline.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../../../../shared/shell-analysis-limits.js";
import { renderApproval } from "./support/render-approval.js";
import { TerminalObservationCommands } from "../TerminalObservationContent.js";
import type { ApprovalRequest } from "../../types.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection } from "../../../../permissions/host-shell-execution-plan.js";
import { buildPermissionEvaluationContext } from "../../../../permissions/evaluation-context.js";
import { formatEvaluationLimits } from "../permissions/PermissionEvaluationContextPanel.js";

function request(host: boolean): ApprovalRequest {
  return {
    id: "host-request", category: "tool", toolName: "bash", toolCategory: "shell",
    args: { command: "printf '%s' '" + "a".repeat(700) + "-final-marker'", executionMode: "host", justification: "Use the configured host client" },
    reason: "Explicit host execution request", source: "builtin", createdAt: Date.now(),
    requireExplicit: true, allowedChoices: ["allow-once", "deny-once"],
    executionCwd: "/workspace/project",
    executionPlan: getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      executionMode: host ? "host" : "default", platform: "darwin", requestedSandbox: true,
      activeCapability: { reason: "Fixture sandbox available", kind: "os-sandbox", confidence: "verified", platform: "darwin",
        confines: { filesystem: true, process: true, network: true } },
    })),
  };
}

describe("explicit host execution approval", () => {
  // Both sentences about saving a rule for a shell that runs outside the container name the condition that decides it: the
  // program lies on a disk where Ave can tell it is the same file, which is NTFS. Plainer words must not lose it.
  it("names the disk kind a saved rule depends on, in both languages", async () => {
    const catalogs = await loadAllLocaleMessages();
    for (const [locale, catalog] of Object.entries(catalogs)) {
      for (const key of ["commandRoute.approvalReason.git-bash-host", "toolApprovalDialog.gitBashExecutableUnverified"] as const) {
        expect(catalog[key], `${locale}:${key}`).toContain("NTFS");
      }
    }
  });

  it("shows the explicit request on both surfaces and the detailed reason on the approval card", () => {
    const plan = buildHostShellExecutionPlan({
      platform: "win32", requestedSandbox: true, shellSubstrate: "mxc", executionMode: "host",
      activeCapability: { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture",
        confines: { filesystem: true, process: true, network: true } },
      bashInterpreter: { cmd: "C:/Shell/bin/bash.exe", windowsFlavor: "msys", shellArgs: (script) => ["-c", script] },
    });
    const projection = getHostShellExecutionPlanAuditProjection(plan);
    const approval = { ...request(true), executionPlan: projection, commandRoute: projection.route };
    const card = renderApproval(approval, () => undefined);
    const block = render(<TerminalObservationCommands observation={{
      sessionId: "session", error: undefined, commands: [{
        id: "command", toolUseId: "command", turnId: "turn", kind: "shell", command: "printf ready",
        cwd: "C:/project", startedAt: 1, finishedAt: 2, durationMs: 1, status: "completed", exitCode: 0,
        route: projection.route, outputTail: "", outputTruncated: false, outputAvailability: "on-completion",
        decisions: [], sandbox: { mode: "unconfined", detail: "" },
      }],
    }} />);
    const cardLabel = card.getByTestId("tool-approval-execution-plan");
    const blockLabel = block.getByTestId("terminal-approved-host-identity");
    expect(cardLabel).toHaveTextContent(t("commandRoute.reason.explicit-host"));
    expect(cardLabel).toHaveTextContent(t("commandRoute.approvalReason.git-bash-host"));
    expect(blockLabel).toHaveTextContent(t("commandRoute.reason.explicit-host"));
    expect(blockLabel).toHaveTextContent(t("commandRoute.reason.git-bash-host"));
    expect(blockLabel).not.toHaveTextContent(t("commandRoute.approvalReason.git-bash-host"));
  });
  it("names runtime evaluation, not the executable identity, on a Git Bash card for git", () => {
    const projection = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "win32", requestedSandbox: true, shellSubstrate: "mxc", homePrivacyVerified: true,
      activeCapability: { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture",
        confines: { filesystem: true, process: true, network: true } },
      bashInterpreter: { cmd: "C:/Shell/bin/bash.exe", windowsFlavor: "msys", shellArgs: (script) => ["-c", script] },
    }));
    const card = renderApproval({
      ...request(false), args: { command: "git log -3" }, executionPlan: projection, commandRoute: projection.route,
      shellRule: { dialect: "bash", exactRule: null, gitBashPrefixRule: null, exactRuleUnavailable: "runtime-evaluation", denyRule: null,
        denyAllowed: false, projectCwd: "C:/project", projectRoot: "C:/project", sessionAllowed: false, persistentAllowed: false },
    }, () => undefined);
    expect(card.getByTestId("tool-approval-execution-plan")).toHaveTextContent(t("commandRoute.approvalReason.git-bash-host"));
    expect(card.getByTestId("allow-always-unavailable-reason")).toHaveTextContent(t("toolApprovalDialog.shellExactRuleRuntimeEvaluation"));
  });

  it("shares the session choice predicate with the environment text", () => {
    const source = (file: string) => readFileSync(join(process.cwd(), "src/ui/renderer/components", file), "utf8");
    expect(source("ToolApprovalContent.tsx")).toMatch(/sessionOffered: offersFloorSessionWaiver\(request\.shellRule\)/);
    expect(source("../../../permissions/approval-decision-model.ts")).toMatch(/"allow-session": offersFloorSessionWaiver\(rule\)/);
  });

  it("shows the exact host warning, reason, environment and full command before consent", () => {
    const { container } = renderApproval(request(true), () => undefined);
    const warning = container.querySelector('[data-testid="tool-approval-host-execution"]');
    expect(warning?.textContent).toContain(t("shellExecution.hostWarning"));
    expect(warning?.textContent).toContain("Use the configured host client");
    expect(container.querySelector('[data-testid="tool-approval-execution-cwd"]')?.textContent).toContain("/workspace/project");
    expect(container.querySelector('[data-testid="tool-approval-shell-facts"]')?.textContent).toContain(t("shellExecution.hostHome"));
    expect(container.querySelector("details")?.open).toBe(true);
    expect(container.textContent).toContain("-final-marker");
  });

  it("spells one drive working directory the same in the cwd line and the evaluation limits", () => {
    const executionCwd = "d:/work/project";
    const evaluationContext = buildPermissionEvaluationContext({
      policyMode: "auto", headless: false, source: "builtin", category: "shell", trustOrigin: "llm-tool-arg",
      executionCwd, allowedDirectories: [executionCwd], pathFields: [], targetFilePaths: [], sensitivePathsAdjacent: [],
    });
    const { container } = renderApproval({ ...request(true), executionCwd, evaluationContext }, () => undefined);
    expect(container.querySelector('[data-testid="tool-approval-execution-cwd"]')?.textContent).toContain("D:\\work\\project");
    expect(formatEvaluationLimits(evaluationContext)).toBe("자동 검토 모드 · 작업 폴더 D:\\work\\project · 허용 폴더 1개");
  });

  it("does not derive the host execution warning from model-provided arguments", () => {
    const { container } = renderApproval(request(false), () => undefined);
    expect(container.querySelector('[data-testid="tool-approval-host-execution"]')).toBeNull();
    expect(container.querySelector('[data-testid="tool-approval-shell-facts"]')?.textContent).toContain(t("shellExecution.temporaryHome"));
  });

  it.each([
    ["en", /exceeded the analysis limit/u],
    ["ko", /분석 한도를 초과했습니다/u],
  ] as const)("shows the analysis-limit reason in %s without offering a sandbox waiver", (locale, copy) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const approval = request(false);
      approval.reason = SHELL_ANALYSIS_LIMIT_REASON;
      approval.reasonCode = "shell-analysis-limit";
      approval.shellAnalysisLimited = true;
      approval.executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
        platform: "linux", requestedSandbox: true,
        activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "linux" },
      }));
      const { container } = renderApproval(approval, () => undefined);
      expect(container.querySelector('[data-testid="approval-ask-reason"]')?.textContent).toMatch(copy);
      const environment = container.querySelector('[data-testid="tool-approval-shell-environment"]')?.textContent;
      expect(environment).toContain(t("shellExecution.sandboxUnavailableOneTime"));
      expect(environment).not.toContain(t("shellExecution.sandboxUnavailableAsk"));
    } finally {
      setLocale(previous);
    }
  });

  describe.each([
    ["en", /the rest of the command past that limit was not checked/i],
    ["ko", /분석 한도 이후의 명령 내용은 확인하지 않았습니다/u],
  ] as const)("analysis-limit disclosure in %s", (locale, notice) => {
    it("preserves the other floor and shows the unchecked command with one-shot choices", () => {
      const previous = getLocale();
      setLocale(locale);
      try {
        const command = `printf %s${" word".repeat(MAX_SHELL_ANALYSIS_TOKENS)}\nprintf 'trailing marker'`;
        const approval = { ...request(false), args: { command }, shellAnalysisLimited: true as const, reason: "This principal requires local approval." };
        const { container, getByTestId } = renderApproval(approval, () => undefined);
        expect(getByTestId("approval-ask-reason")).toHaveTextContent(approval.reason);
        expect.soft(container.textContent).toMatch(notice);
        const commandRow = getByTestId("tool-approval-input");
        expect.soft(commandRow).toBeVisible();
        expect(commandRow.textContent).toBe(command);
        expect(Array.from(container.querySelectorAll("details pre")).at(-1)?.textContent).toContain("trailing marker");
        expect(getByTestId(TEST_IDS.approveButton)).toHaveTextContent(t("toolApprovalDialog.allowOnce"));
        expect(getByTestId(TEST_IDS.approveButton)).toBeEnabled();
        expect(getByTestId(TEST_IDS.denyButton)).toHaveTextContent(t("toolApprovalDialog.decisionDeny"));
        expect(getByTestId(TEST_IDS.denyButton)).toBeEnabled();
        expect(getByTestId(TEST_IDS.allowSessionButton)).toBeDisabled();
      } finally {
        setLocale(previous);
      }
    });

    it.each(["host", "contained"] as const)("shows the unchecked notice and the full %s command before consent", (route) => {
      const previous = getLocale();
      setLocale(locale);
      try {
        const approval = request(false);
        const command = `printf '%s'${" word".repeat(MAX_SHELL_ANALYSIS_TOKENS)}\nprintf 'trailing marker'`;
        approval.args = { command };
        approval.reason = SHELL_ANALYSIS_LIMIT_REASON;
        approval.reasonCode = "shell-analysis-limit";
        approval.shellAnalysisLimited = true;
        if (route === "host") {
          approval.executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
            platform: "darwin", requestedSandbox: false,
            activeCapability: { reason: "Fixture sandbox disabled", kind: "none", confidence: "verified", platform: "darwin" },
          }));
        }
        const { container, getByTestId } = renderApproval(approval, () => undefined);
        const commandRow = getByTestId("tool-approval-input");
        expect.soft(getByTestId("approval-ask-reason").textContent).toMatch(notice);
        expect.soft(commandRow).toBeVisible();
        expect(commandRow.textContent).toBe(command);
        const fullInput = Array.from(container.querySelectorAll("details pre")).at(-1);
        expect(fullInput?.textContent).toContain("trailing marker");
      } finally {
        setLocale(previous);
      }
    });
  });

  it.each(["en", "ko"] as const)("shows a one-time boundary warning in %s", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const approval = request(false);
      approval.reason = SHELL_ANALYSIS_LIMIT_REASON;
      approval.reasonCode = "shell-analysis-limit";
      approval.shellAnalysisLimited = true;
      approval.executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
        platform: "linux", requestedSandbox: false, unavailableSandboxRequiresAsk: true,
        activeCapability: { reason: "Fixture sandbox disabled", kind: "none", confidence: "verified", platform: "linux" },
      }));
      const { getByTestId } = renderApproval(approval, () => undefined);
      const environment = getByTestId("tool-approval-shell-environment");
      expect(environment.textContent).toMatch(locale === "en" ? /approve this command once/i : /이 명령을 한 번만 승인/u);
      expect(environment.textContent).not.toContain(t("shellExecution.boundaryUnverifiedAsk"));
    } finally {
      setLocale(previous);
    }
  });

  it.each(["en", "ko"] as const)("uses one-time wording for an under-budget competing floor in %s", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const approval = request(false);
      approval.args = { command: "printf ready" };
      approval.reason = "This principal requires local approval.";
      approval.reasonCode = "other-principal";
      approval.executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
        platform: "linux", requestedSandbox: false, unavailableSandboxRequiresAsk: true,
        activeCapability: { reason: "Fixture sandbox disabled", kind: "none", confidence: "verified", platform: "linux" },
      }));
      const { getByTestId } = renderApproval(approval, () => undefined);
      expect(getByTestId(TEST_IDS.allowSessionButton)).toBeDisabled();
      expect(getByTestId("tool-approval-shell-environment")).toHaveTextContent(t("shellExecution.boundaryUnverifiedOneTime"));
    } finally {
      setLocale(previous);
    }
  });

  // An unavailable sandbox is a forced ask: the card says the sandbox is unavailable and shows the host warning, without the explicit-request justification.
  it("warns that the sandbox is unavailable on the forced fallback ask, with what to install", () => {
    const fallback = request(false);
    fallback.args = { command: "printf fallback" };
    fallback.shellRule = {
      dialect: "bash", exactRule: null, denyRule: null, projectCwd: "/workspace/project", projectRoot: "/workspace/project",
      floorSessionOnly: true, sessionAllowed: true, persistentAllowed: false, denyAllowed: false,
    };
    fallback.executionPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "linux", requestedSandbox: true, unavailableCauses: ["missing-bwrap"],
      activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "linux" },
    }));
    const { container, getByTestId } = renderApproval(fallback, () => undefined);
    const environment = container.querySelector('[data-testid="tool-approval-shell-environment"]')?.textContent;
    expect(environment).toContain(t("shellExecution.sandboxUnavailableAsk"));
    expect(getByTestId(TEST_IDS.allowSessionButton)).toBeEnabled();
    expect(environment).toContain(t("shellExecution.sandboxInstallHint", { packages: "bubblewrap (bwrap)" }));
    const host = container.querySelector('[data-testid="tool-approval-host-execution"]')?.textContent;
    expect(host).toContain(t("shellExecution.hostWarning"));
    expect(host).not.toContain(t("shellExecution.justification"));
  });
});
