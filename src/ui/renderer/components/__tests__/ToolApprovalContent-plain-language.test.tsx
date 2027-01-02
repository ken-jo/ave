// @vitest-environment jsdom
/** The default card view is read by people who cannot read code: no tool ids, OS names, UUIDs, raw JSON or host jargon outside "Review details". */
import "../../../../../test/renderer/setup.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import { selectDecision } from "./support/decision-bar.js";
import type { ApprovalRequest } from "../../types.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { setLocale } from "../../../../i18n/runtime.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection } from "../../../../permissions/host-shell-execution-plan.js";

const SESSION = "e89f3f1d-1ffa-43a0-ad7e-cf06ec47148f";

function renderCard(request: ApprovalRequest) {
  vi.stubGlobal("ave", { userApproval: { record: vi.fn().mockResolvedValue({ ok: true }) } });
  return render(<ToolApprovalContent conversationLabel="대화" open request={request} onDecide={vi.fn()} />);
}

/** Text a person sees without opening "Review details". */
function defaultViewText(): string {
  const panel = screen.getByTestId("tool-approval-panel").cloneNode(true) as HTMLElement;
  panel.querySelector(`[data-testid="${TEST_IDS.approvalReviewDetails}"]`)?.remove();
  return panel.textContent ?? "";
}

const detailsText = () => screen.getByTestId(TEST_IDS.approvalReviewDetails).textContent ?? "";

function sandboxedShell(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "plain-shell", category: "tool", kind: "tool", toolName: "bash", toolCategory: "shell", source: "builtin",
    trustOrigin: "file-content", sessionId: SESSION,
    args: { command: "cd '/tmp/project' && awk -F, 'NR>1{s[$2]+=$3} END{for(b in s) print b, s[b]}' sales.csv" },
    reason: "another principal's request requires local allow-once approval", reasonCode: "other-principal",
    createdAt: 0, requireExplicit: true, allowedChoices: ["allow-once", "deny-once"], forceExplicit: true,
    ruleVerdict: { level: "medium", reason: "shell requires runtime evaluation" },
    executionPlan: getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      executionMode: "default", platform: "darwin", requestedSandbox: true,
      activeCapability: { reason: "fixture", kind: "os-sandbox", confidence: "verified", platform: "darwin",
        confines: { filesystem: true, process: true, network: true } },
    })),
    ...overrides,
  } as ApprovalRequest;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("ko");
});

describe("approval card default view in plain words", () => {
  it("keeps tool ids, origin jargon, OS names and shell internals behind the details", () => {
    renderCard(sandboxedShell());
    const shown = defaultViewText();
    for (const jargon of ["builtin:bash", "모델 생성 인자", "파일 내용 기반", "darwin", "셸 HOME", "호스트 CLI 로그인", "입력은 필요하지 않습니다", SESSION, "another principal"]) {
      expect(shown, jargon).not.toContain(jargon);
    }
    // The facts stay available.
    const details = detailsText();
    expect(details).toMatch(/도구: ?bash/u);
    expect(details).not.toContain("builtin");
    expect(details).toContain("이 컴퓨터의 격리된 환경");
    // The conversation is named by its title, on the card and in the details; its id is in the audit rows, not on the card.
    expect(details).not.toContain(SESSION);
    // The host's own reason stays reachable for review: several sources share this code with different reasons.
    expect(details).toContain("another principal's request requires local allow-once approval");
    // The row can carry a model-chosen sub-agent title, so it is labelled as where the request came from, not as a host fact.
    expect(screen.getByTestId("approval-host-reason")).toHaveTextContent(/^요청 출처:/u);
    expect(details).not.toContain("호스트 기록 사유");
  });

  it("says in plain words why a request not typed by the person is asked every time", () => {
    renderCard(sandboxedShell());
    expect(screen.getByTestId("approval-ask-reason")).toHaveTextContent("직접 입력한 내용이 아닌 곳");
  });

  it("states the missing OS isolation without the jargon", () => {
    renderCard({
      id: "plain-fetch", category: "tool", kind: "tool", toolName: "web_fetch", toolCategory: "network", source: "builtin",
      trustOrigin: "llm-tool-arg", args: { url: "https://example.com/" }, reason: "User confirmation required", createdAt: 0,
      requireExplicit: false, sandboxCapability: { kind: "none", confidence: "verified", platform: "darwin", reason: "in-process" },
    } as ApprovalRequest);
    const shown = defaultViewText();
    expect(shown).not.toContain("OS 격리 없음");
    expect(screen.getByTestId("tool-approval-sandbox")).toHaveTextContent("격리되지 않고");
  });

  it("explains plainly why the lasting allow is unavailable on a card the host answers once only", () => {
    renderCard(sandboxedShell());
    expect(screen.getByTestId(TEST_IDS.allowSessionButton)).toBeDisabled();
    expect(screen.getByTestId(TEST_IDS.approveButton)).toHaveTextContent("한 번만 허용");
    const shown = defaultViewText();
    expect(shown).not.toContain("호스트가 이 요청을");
    expect(shown).toContain("한 번씩만 허용할 수 있습니다");
  });

  it("names the remember scope by its folder and keeps the full path in the details", () => {
    renderCard({
      // A folder-scoped memory; a web_fetch site allow is conversation-scoped and names no folder.
      id: "plain-remember", category: "tool", kind: "tool", toolName: "routine_schedule", toolCategory: "write", source: "builtin",
      trustOrigin: "llm-tool-arg", sessionId: SESSION, args: { name: "daily" }, reason: "User confirmation required",
      createdAt: 0, requireExplicit: false, persistentAllowAllowed: true, persistentApprovalCwd: "/private/tmp/w1/cx5/ptmeasure/scratch-project",
      ruleVerdict: { level: "low", reason: "routine schedule" },
      approvalMemory: { kind: "args" },
    } as ApprovalRequest);
    selectDecision("allow-project");
    const shown = defaultViewText();
    expect(shown).not.toContain("/private/tmp/w1/cx5/ptmeasure");
    expect(shown).toContain("scratch-project");
    expect(detailsText()).toContain("/private/tmp/w1/cx5/ptmeasure/scratch-project");
  });

  it("uses one name for the conversation-long allow", () => {
    renderCard({
      id: "plain-session", category: "tool", kind: "tool", toolName: "write_file", toolCategory: "write", source: "builtin",
      trustOrigin: "llm-tool-arg", sessionId: SESSION, args: { path: "/tmp/project/a.txt", content: "x" }, reason: "User confirmation required",
      createdAt: 0, requireExplicit: false,
    } as ApprovalRequest);
    expect(screen.getByTestId(TEST_IDS.allowSessionButton)).toHaveTextContent("이번 대화 동안 허용");
  });

  it("shows a web address decoded, and a long query as host and path only", () => {
    renderCard({
      id: "plain-url", category: "tool", kind: "tool", toolName: "web_fetch", toolCategory: "network", source: "builtin",
      trustOrigin: "llm-tool-arg", args: { url: "https://ko.wikipedia.org/wiki/%EC%84%B8%EC%A2%85?action=render&lang=ko&variant=ko-kr&useskin=vector&printable=yes" },
      reason: "User confirmation required", createdAt: 0, requireExplicit: false,
    } as ApprovalRequest);
    const primary = screen.getByTestId("approval-action-primary").textContent ?? "";
    expect(primary).toContain("ko.wikipedia.org/wiki/세종");
    expect(primary).not.toContain("%EC");
    expect(primary).not.toContain("useskin");
    expect(detailsText()).toContain("https://ko.wikipedia.org/wiki/세종?action=render");
  });

  it("asks to create a new file and previews what it will hold", () => {
    renderCard({
      id: "plain-new-file", category: "tool", kind: "tool", toolName: "write_file", toolCategory: "write", source: "builtin",
      trustOrigin: "llm-tool-arg", args: { path: "/tmp/project/report.md", content: `# 분기 보고\n${"매출 요약 줄\n".repeat(40)}끝-마커` },
      reason: "User confirmation required", reasonCode: "file-write", createdAt: 0, requireExplicit: false, targetAbsent: true,
    } as ApprovalRequest);
    const shown = defaultViewText();
    expect(shown).toContain("파일을 만들어도 될까요?");
    expect(shown).not.toContain("수정해도");
    // The absence was checked when the card was built; the file may appear before the answer, so the card says when it looked.
    expect(shown).not.toContain("새 파일");
    expect(screen.getByTestId("approval-ask-reason")).toHaveTextContent("확인한 시점에는 이 파일이 없었습니다.");
    const preview = screen.getByTestId("approval-content-preview");
    expect(preview).toHaveTextContent("# 분기 보고");
    expect(preview.textContent).not.toContain("끝-마커");
  });

  it("keeps the change wording for a file that already exists", () => {
    renderCard({
      id: "plain-overwrite", category: "tool", kind: "tool", toolName: "write_file", toolCategory: "write", source: "builtin",
      trustOrigin: "llm-tool-arg", args: { path: "/tmp/project/report.md", content: "new" },
      reason: "User confirmation required", createdAt: 0, requireExplicit: false,
    } as ApprovalRequest);
    expect(defaultViewText()).toContain("이 파일을 수정해도 될까요?");
    expect(screen.getByTestId("approval-content-preview")).toHaveTextContent("new");
  });

  // The usability run showed "이 프로젝트: /private/tmp/w1/cx5/ptmeasure/scratch-project": the active project's real path, a detail.
  it("names the project a shell rule is saved for by its folder and keeps the path in the details", () => {
    const root = "/private/tmp/w1/cx5/ptmeasure/scratch-project";
    renderCard({
      id: "plain-shell-project", category: "tool", kind: "tool", toolName: "bash", toolCategory: "shell", source: "builtin",
      trustOrigin: "llm-tool-arg", args: { command: "df -h" }, reason: "Review shell command", createdAt: 0, requireExplicit: false,
      persistentAllowAllowed: true, persistentApprovalCwd: root,
      shellRule: { dialect: "bash", denyRule: "Bash(df -h)", denyAllowed: true, exactRule: "Bash(df -h)", projectCwd: root, projectRoot: root,
        sessionAllowed: true, persistentAllowed: true },
    } as ApprovalRequest);
    const shown = defaultViewText();
    expect(shown).not.toContain("/private/tmp/w1/cx5/ptmeasure");
    expect(screen.getByTestId("approval-shell-rule-scope-target")).toHaveTextContent("scratch-project");
    expect(detailsText()).toContain(root);
  });
});

// Every code the decision pipeline can put on this card; a user-owned surface's codes go to that surface's own card.
function pipelineCardReasonCodes(): string[] {
  const source = readFileSync("src/permissions/decision-pipeline.ts", "utf8");
  const floors = /PERMISSION_FLOOR_CODES = \[([^\]]*)\]/u.exec(source)?.[1] ?? "";
  return [...new Set([
    ...[...floors.matchAll(/"([a-z-]+)"/gu)].map((match) => match[1] ?? ""),
    ...[...source.matchAll(/(?:askHuman|applyMode)\(request, "([a-z-]+)"/gu)].map((match) => match[1] ?? ""),
    ...[...source.matchAll(/outcome: "ask", reasonCode: "([a-z-]+)"/gu)].map((match) => match[1] ?? ""),
  ])].filter((code) => !code.startsWith("user-owned-surface-"));
}

describe("coded ask reasons on a Korean card", () => {
  // A browser navigation asks through its own consent with the destination-rule code.
  const codes = [...pipelineCardReasonCodes(), "destination-rule-ask"];
  const hostReason = "Host reason sentence in English.";

  it("finds the pipeline's card codes", () => {
    expect(codes).toEqual(expect.arrayContaining(["shell-approval", "network-approval", "protected-path", "rule-ask", "review-required"]));
  });

  it.each(codes)("words %s in Korean instead of the host's English reason", (reasonCode) => {
    renderCard(sandboxedShell({ reasonCode, reason: hostReason, ruleVerdict: undefined,
      ...(reasonCode === "critical-delete" ? { reasonDetail: { deletedRoot: "/workspace/project" } } : {}) }));
    const asked = screen.getByTestId("approval-ask-reason").textContent ?? "";
    expect(asked).toMatch(/[가-힣]/u);
    expect(asked).not.toBe(hostReason);
    expect(detailsText()).toContain(asked);
    // The other-principal details keep the principal's own text as a labelled source fact.
    const panel = screen.getByTestId("tool-approval-panel").cloneNode(true) as HTMLElement;
    panel.querySelector('[data-testid="approval-host-reason"]')?.remove();
    if (reasonCode !== "rule-ask") expect(panel.textContent).not.toContain(hostReason);
  });

  it.each([
    ["exfiltration-guardrail", "Network request carries an exfiltration signal: query-secret"],
    ["rule-analysis-ask", "Shell rule analysis could not prove the operand."],
  ])("keeps the %s host detail as a details row under the worded ask", (reasonCode, reason) => {
    renderCard(sandboxedShell({ reasonCode, reason, ruleVerdict: undefined }));
    expect(screen.getByTestId("approval-ask-reason").textContent).not.toContain(reason);
    expect(screen.getByTestId("approval-host-reason")).toHaveTextContent(reason);
  });

  it("names the deleted root on a critical-delete card and keeps the host sentence when no root is known", () => {
    renderCard(sandboxedShell({ reasonCode: "critical-delete", reason: "Deleting this root requires a fresh human approval.",
      reasonDetail: { deletedRoot: "/workspace/project" }, ruleVerdict: undefined }));
    const asked = screen.getByTestId("approval-ask-reason").textContent ?? "";
    expect(asked).toContain("/workspace/project");
    expect(asked).not.toContain("Deleting this root");
    cleanup();
    renderCard(sandboxedShell({ reasonCode: "critical-delete", reason: "Deleting this root requires a fresh human approval.", ruleVerdict: undefined }));
    expect(screen.getByTestId("approval-ask-reason")).toHaveTextContent("Deleting this root requires a fresh human approval.");
  });
});
