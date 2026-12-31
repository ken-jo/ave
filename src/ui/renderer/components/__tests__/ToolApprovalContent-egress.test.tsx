// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import { openDecisionMenu, selectDecision } from "./support/decision-bar.js";
import type { ApprovalRequest } from "../../types.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import { ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../../hooks/use-approval.js";
import { HOME_FOLDER_REFUSED } from "../../../../shared/permissions-events.js";

const RULE = "Network(downloads.example.com:443)";

const request = {
  id: "domain-ask", category: "tool", kind: "egress-host", toolName: "bash",
  toolCategory: "network", args: { host: "downloads.example.com", port: 443 },
  reason: "A sandboxed command requested a connection", createdAt: 0, sessionId: "conversation-1",
  requireExplicit: true, allowedChoices: ["allow-once", "deny-once"],
  egressHost: { host: "downloads.example.com", port: 443, rule: RULE, network: "public", scopes: ["once", "session", "project", "always"], projectCwd: "/workspace/project" },
} satisfies ApprovalRequest;

function renderCard(ask: ApprovalRequest, onDecide = vi.fn(), interactionLocked = false) {
  render(<ToolApprovalContent open request={ask} conversationLabel="project session" interactionLocked={interactionLocked} onDecide={onDecide} />);
  return onDecide;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// Owner 2026-10-25 (unified approval card): the network card draws the same Deny ▾ | Allow for session ▾ | Allow once row as every card.
describe("network approval dock card", () => {
  it("draws the shared row and allows once without saving anything", () => {
    const record = vi.fn();
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard(request);
    expect(screen.getByTestId("approval-decision-bar")).toHaveAttribute("data-approval-variant", "network");
    expect(screen.getByTestId("egress-approval-target")).toHaveTextContent("downloads.example.com:443");
    expect(screen.getByTestId("approval-help-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("egress-approval-card")).toHaveTextContent(t("egressApprovalCard.revokeHint"));
    expect(screen.getByTestId(TEST_IDS.allowSessionButton)).toHaveTextContent(t("toolApprovalDialog.decisionAllowSession"));
    fireEvent.click(screen.getByTestId(TEST_IDS.approveButton));
    expect(onDecide).toHaveBeenCalledWith("allow-once", undefined, { egressScope: "once" });
    expect(record).not.toHaveBeenCalled();
    expect(screen.queryByTestId("allow-always-exact-scope")).not.toBeInTheDocument();
  });

  it.each([
    ["allow-session", "session"],
    ["allow-project", "project"],
    ["allow-everywhere", "always"],
  ] as const)("an unedited %s answers with the %s grant and saves no rule", (choice, scope) => {
    const record = vi.fn();
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard(request);
    selectDecision(choice);
    expect(screen.getByTestId("approval-rule-pattern")).toHaveTextContent(RULE);
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(onDecide).toHaveBeenCalledWith("allow-once", undefined, { egressScope: scope });
    expect(record).not.toHaveBeenCalled();
  });

  it("Deny denies once, and Always deny saves the host deny rule first", async () => {
    const record = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard(request);
    fireEvent.click(screen.getByTestId(TEST_IDS.denyButton));
    expect(onDecide).toHaveBeenLastCalledWith("deny-once");
    expect(record).not.toHaveBeenCalled();
    selectDecision("deny-always");
    fireEvent.click(screen.getByTestId(TEST_IDS.denyButton));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "domain-ask", decision: "deny", scope: "persistent", rule: { action: "deny", scope: "always" },
    }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(2));
    expect(onDecide).toHaveBeenLastCalledWith("deny-once");
  });

  // A wildcard host allow decides only sandboxed commands' connections: the card says so while it is edited, and shows the host's warning on save.
  it("an edited wildcard host allow warns while edited, saves the host rule, shows the host's warning, then allows once", async () => {
    const record = vi.fn().mockResolvedValue({ ok: true, warning: "wildcard-allow-sandboxed-only" });
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard(request);
    selectDecision("allow-project");
    fireEvent.click(screen.getByTestId("approval-edit-rule"));
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(api.example.com)" } });
    expect(screen.queryByTestId("approval-rule-wildcard-warning")).toBeNull();
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(*.example.com)" } });
    expect(screen.getByTestId("approval-rule-wildcard-warning")).toHaveTextContent(t("toolApprovalDialog.wildcardHostAllowSandboxedOnly"));
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      decision: "allow", scope: "persistent", rule: { action: "allow", scope: "project", pattern: "Network(*.example.com)" },
    }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-once", undefined, { egressScope: "once" }));
    expect(screen.getByTestId("egress-approval-save-warning")).toHaveTextContent(t("toolApprovalDialog.wildcardHostAllowSandboxedOnly"));
  });

  it("a wildcard host deny carries no warning", () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn() } });
    renderCard(request);
    selectDecision("deny-always");
    fireEvent.click(screen.getByTestId("approval-edit-rule"));
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(*.example.com)" } });
    expect(screen.queryByTestId("approval-rule-wildcard-warning")).toBeNull();
  });

  // One component for every network decision: a request without its payload draws the shared row with Deny only.
  it("draws a request without its payload as the shared row, Deny only", () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn() } });
    const onDecide = renderCard({ ...request, egressHost: undefined });
    expect(screen.getByTestId("egress-approval-card")).toHaveTextContent(t("egressApprovalCard.invalid"));
    expect(screen.getByTestId("approval-decision-bar")).toHaveAttribute("data-approval-variant", "one-shot");
    expect(screen.queryByTestId(TEST_IDS.allowSessionButton)).toBeNull();
    expect(screen.queryByTestId(TEST_IDS.approveButton)).toBeNull();
    expect(openDecisionMenu("deny-always")).toHaveAttribute("data-disabled");
    fireEvent.keyDown(screen.getByTestId("approval-choice-deny-always"), { key: "Escape" });
    fireEvent.click(screen.getByTestId(TEST_IDS.denyButton));
    expect(onDecide).toHaveBeenCalledWith("deny-once");
  });

  it("keeps the ask pending and says why when the host refuses the rule", async () => {
    const record = vi.fn().mockResolvedValue({ ok: false, error: "rule-does-not-match", message: "Network(other.org) does not deny this request" });
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard(request);
    selectDecision("deny-always");
    fireEvent.click(screen.getByTestId("approval-edit-rule"));
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(other.org)" } });
    fireEvent.click(screen.getByTestId(TEST_IDS.denyButton));
    await waitFor(() => expect(screen.getByTestId("egress-approval-save-error"))
      .toHaveTextContent(`${t("formatIpcError.ruleDoesNotMatch")} (Network(other.org) does not deny this request)`));
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("says on a card asked by name that the address may stay unchecked, and nothing about it elsewhere", () => {
    renderCard({ ...request, egressHost: { ...request.egressHost, mayBeUnchecked: true } });
    expect(screen.getByTestId("egress-approval-may-be-unchecked")).toHaveTextContent(t("egressApprovalCard.mayBeUnchecked"));
    cleanup();
    renderCard(request);
    expect(screen.queryByTestId("egress-approval-may-be-unchecked")).toBeNull();
  });

  it("offers no host rule for an address literal", () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn() } });
    renderCard({ ...request, egressHost: { ...request.egressHost!, host: "203.0.113.7", rule: null } });
    expect(openDecisionMenu("deny-always")).toHaveAttribute("data-disabled");
    expect(screen.getByTestId("approval-choice-deny-always-reason")).toHaveTextContent(t("toolApprovalDialog.networkRuleUnavailable"));
    fireEvent.keyDown(screen.getByTestId("approval-choice-deny-always"), { key: "Escape" });
    selectDecision("allow-everywhere");
    expect(screen.queryByTestId("approval-edit-rule")).toBeNull();
  });

  it("refuses the lasting allows a local destination is not offered", () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn() } });
    renderCard({ ...request, egressHost: { ...request.egressHost!, network: "local", scopes: ["once", "session"], projectCwd: undefined } });
    expect(screen.getByTestId("egress-approval-local-warning")).toHaveTextContent(t("egressApprovalCard.localWarningConversation"));
    openDecisionMenu("allow-project");
    expect(screen.getByTestId("approval-choice-allow-session")).not.toHaveAttribute("data-disabled");
    for (const choice of ["allow-project", "allow-everywhere"]) {
      expect(screen.getByTestId(`approval-choice-${choice}`)).toHaveAttribute("data-disabled");
      expect(screen.getByTestId(`approval-choice-${choice}-reason`)).toHaveTextContent(t("toolApprovalDialog.networkLocalScopeNotOffered"));
    }
  });

  it("explains both effects of an edited conversation rule for a local destination", () => {
    const previous = getLocale();
    setLocale("en");
    try {
      renderCard({ ...request, egressHost: {
        host: "nas.local", port: 445, rule: "Network(nas.local:445)", network: "local", scopes: ["once", "session"],
      } });
      const banner = screen.getByTestId("egress-approval-local-warning");
      expect(banner).toHaveTextContent("You can allow it for this conversation.");
      selectDecision("allow-session");
      fireEvent.click(screen.getByTestId("approval-edit-rule"));
      fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(nas.local)" } });
      expect.soft(banner).not.toHaveTextContent("You can allow it for this conversation.");
      const editor = screen.getByTestId("approval-rule-scope");
      expect.soft(editor).toHaveTextContent(/public connections.*this conversation/i);
      expect.soft(editor).toHaveTextContent(/local.*current invocation.*new invocation.*ask/i);
      expect.soft(banner).toHaveTextContent(editor.textContent ?? "");
      fireEvent.click(screen.getByTestId("approval-help-toggle"));
      const help = screen.getByTestId("approval-help");
      const conversation = within(help).getAllByTestId("approval-help-scope").find(row => row.dataset.choice === "allow-session");
      expect(conversation).toHaveTextContent(editor.textContent ?? "");
    } finally {
      cleanup();
      setLocale(previous);
    }
  });

  it("locks every decision while Settings holds the request", () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn() } });
    renderCard({ ...request, egressHost: { ...request.egressHost!, scopes: ["once"] } }, vi.fn(), true);
    for (const testId of [TEST_IDS.denyButton, TEST_IDS.allowSessionButton, TEST_IDS.approveButton, "approval-deny-menu", "approval-allow-menu"]) {
      expect(screen.getByTestId(testId)).toBeDisabled();
    }
  });
});

describe("network approval dock card while boot refuses the home folder", () => {
  function expectOneTimeHelp(choice: string, action: string) {
    const toggle = screen.queryByTestId("approval-help-toggle");
    expect.soft(toggle).toBeInTheDocument();
    if (toggle) fireEvent.click(toggle);
    const scope = screen.queryAllByTestId("approval-help-scope").find((item) => item.dataset.choice === choice);
    expect.soft(scope?.textContent ?? "").toContain(action);
    expect.soft(scope?.textContent ?? "").toContain("이 선택을 저장하지 않습니다.");
    expect.soft(screen.getByTestId("egress-approval-card")).not.toHaveTextContent(t("egressApprovalCard.revokeHint"));
  }

  it("says the connection was denied once when the deny rule cannot be saved", async () => {
    const record = vi.fn().mockResolvedValue({ ok: false, error: HOME_FOLDER_REFUSED });
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = vi.fn();
    const notice = vi.fn();
    render(
      <ApprovalSurfaceProvider value={{ notice } as unknown as ApprovalSurfaceContextValue}>
        <ToolApprovalContent open request={{ ...request, homeFolderRefused: true }} conversationLabel="project session" onDecide={onDecide} />
      </ApprovalSurfaceProvider>,
    );
    expectOneTimeHelp("deny-always", "이번 한 번만 거부합니다.");
    selectDecision("deny-always");
    expect(screen.getByTestId("approval-refused-deny-scope")).toHaveTextContent(t("approvalHelp.scopeDenyOnceRefused"));
    fireEvent.click(screen.getByTestId(TEST_IDS.denyButton));
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny-once"));
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(t("toolApprovalDialog.homeFolderRefusedDeniedOnce"));
  });

  it.each([
    ["allow-project", "project", false],
    ["allow-everywhere", "always", false],
    ["allow-project", "project", true],
    ["allow-everywhere", "always", true],
  ] as const)("explains and answers %s once (scope: %s, edited: %s)", async (choice, scope, edited) => {
    const record = vi.fn().mockResolvedValue({ ok: false, error: HOME_FOLDER_REFUSED });
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard({ ...request, homeFolderRefused: true });
    fireEvent.click(screen.getByTestId("approval-help-toggle"));
    const scopeRow = screen.getAllByTestId("approval-help-scope").find((item) => item.dataset.choice === choice);
    const outcome = t("approvalHelp.egressScopeRefused", { target: "downloads.example.com:443" });
    selectDecision(choice);
    expect.soft(scopeRow).toHaveTextContent(outcome);
    expect.soft(screen.queryByTestId("egress-approval-scope-hint")).toHaveTextContent(outcome);
    expect.soft(screen.getByTestId("approval-help")).toHaveTextContent("이 명령이 끝날 때까지 이 호스트와 포트에 연결할 수 있습니다.");
    expect.soft(screen.getByTestId("egress-approval-card")).not.toHaveTextContent(t("egressApprovalCard.revokeHint"));
    if (edited) {
      fireEvent.click(screen.getByTestId("approval-edit-rule"));
      fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(*.example.com)" } });
      expect.soft(screen.getByTestId("approval-rule-wildcard-warning")).toHaveTextContent(outcome);
    }
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { egressScope: "once" }));
    if (edited) {
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scope: "persistent", rule: { action: "allow", scope, pattern: "Network(*.example.com)" },
      }));
    } else {
      expect(record).not.toHaveBeenCalled();
    }
  });

  it("keeps the conversation grant when home is refused", () => {
    const record = vi.fn();
    vi.stubGlobal("ave", { userApproval: { record } });
    const onDecide = renderCard({ ...request, homeFolderRefused: true });
    const toggle = screen.queryByTestId("approval-help-toggle");
    if (toggle) fireEvent.click(toggle);
    const scope = screen.queryAllByTestId("approval-help-scope").find((item) => item.dataset.choice === "allow-session");
    expect.soft(scope?.textContent ?? "").toContain(t("approvalHelp.egressSession"));
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { egressScope: "session" });
    expect(record).not.toHaveBeenCalled();
  });

  it("explains a forced egress request as one connection", () => {
    const onDecide = renderCard({
      ...request, homeFolderRefused: true, humanOnlyFloor: true,
      egressHost: { ...request.egressHost, scopes: ["once"] },
    });
    fireEvent.click(screen.getByTestId("approval-help-toggle"));
    expect(screen.getByTestId("approval-help")).toHaveTextContent(t("approvalHelp.egressOneConnection"));
    expect(screen.queryByTestId("egress-approval-scope-hint")).toBeNull();
    fireEvent.click(screen.getByTestId(TEST_IDS.approveButton));
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { egressScope: "once" });
  });
});

describe("egress choice outcomes", () => {
  it("describes the edited conversation rule's matching destinations", () => {
    renderCard({ ...request, homeFolderRefused: true });
    fireEvent.click(screen.getByTestId("approval-help-toggle"));
    selectDecision("allow-session");
    fireEvent.click(screen.getByTestId("approval-edit-rule"));
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(*.example.com)" } });
    const row = screen.getAllByTestId("approval-help-scope").find((item) => item.dataset.choice === "allow-session");
    expect(row).toHaveTextContent("Network(*.example.com)");
  });

  it("describes a direct-ask conversation answer independently of one connection", () => {
    const onDecide = renderCard({
      ...request, explicitAskRule: true, homeFolderRefused: true, allowedChoices: ["allow-once", "allow-session", "deny-once"],
      egressHost: { ...request.egressHost, rule: null, scopes: ["once"] },
    });
    fireEvent.click(screen.getByTestId("approval-help-toggle"));
    const row = screen.getAllByTestId("approval-help-scope").find((item) => item.dataset.choice === "allow-session");
    expect.soft(row).toHaveTextContent("downloads.example.com:443");
    expect.soft(row).not.toHaveTextContent(t("approvalHelp.egressOneConnection"));
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-session", undefined, { egressScope: "once" });
  });

  it("reports invocation reuse and the port after refusal of an edited durable rule", async () => {
    const notice = vi.fn();
    const onDecide = vi.fn();
    vi.stubGlobal("ave", { userApproval: { record: vi.fn().mockResolvedValue({ ok: false, error: HOME_FOLDER_REFUSED }) } });
    render(
      <ApprovalSurfaceProvider value={{ notice } as unknown as ApprovalSurfaceContextValue}>
        <ToolApprovalContent open request={{ ...request, homeFolderRefused: true }} conversationLabel="test" onDecide={onDecide} />
      </ApprovalSurfaceProvider>,
    );
    selectDecision("allow-project");
    fireEvent.click(screen.getByTestId("approval-edit-rule"));
    fireEvent.change(screen.getByTestId("approval-rule-input"), { target: { value: "Network(*.example.com:443)" } });
    fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { egressScope: "once" }));
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("downloads.example.com:443"));
  });
});
