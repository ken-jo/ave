// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import { selectDecision } from "./support/decision-bar.js";
import { ApprovalHelpContext, type ApprovalHelpGuide } from "../../onboarding/approval-help-context.js";
import type { ApprovalRequest } from "../../types.js";
import type { ShellRuleApproval } from "../../../../shared/permissions-events.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { t } from "../../../../i18n/runtime.js";
import { permissionFloorCode } from "../../../../permissions/decision-pipeline.js";

const EXACT_RULE = "Bash(npm test)";

function exactRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "help-exact", category: "tool", kind: "tool", toolCategory: "write", toolName: "edit_file",
    args: { path: "/workspace/project/notes.txt" }, source: "builtin", reason: "Review edit", createdAt: 1,
    requireExplicit: false, reviewerVerdict: { level: "medium", reason: "Review edit" }, sessionId: "session-1",
    persistentAllowAllowed: true, exactRecordAllowed: true, persistentApprovalCwd: "/workspace/project",
    approvalCacheKey: "help-exact-key", trustOrigin: "user-keyboard",
    ...overrides,
  };
}

function shellRule(overrides: Partial<ShellRuleApproval> = {}): ShellRuleApproval {
  return {
    dialect: "bash", exactRule: EXACT_RULE, denyRule: EXACT_RULE, denyAllowed: true,
    projectCwd: "/workspace/project", projectRoot: "/workspace/project", sessionAllowed: true, persistentAllowed: true,
    ...overrides,
  };
}

function shellRequest(rule: Partial<ShellRuleApproval> = {}, overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return exactRequest({ id: "help-shell", toolName: "bash", toolCategory: "shell", args: { command: "npm test" }, shellRule: shellRule(rule), ...overrides });
}

/** The no-confinement floor card: answered once, or for this conversation only when the host offers the waiver. */
function floorRequest(sessionWaiver: boolean): ApprovalRequest {
  return shellRequest(
    { exactRule: null, denyRule: null, denyAllowed: false, floorSessionOnly: true, sessionAllowed: sessionWaiver, persistentAllowed: false },
    { id: "help-floor", reasonCode: "sandbox-unavailable", requireExplicit: true, persistentAllowAllowed: false },
  );
}

function folderRequest(): ApprovalRequest {
  return exactRequest({
    id: "help-folder", kind: "out-of-allowed-dir", toolName: "read_file", toolCategory: "read", args: { path: "/elsewhere/data/a.txt" },
    outOfAllowedDir: { candidatePath: "/elsewhere/data/a.txt", suggestedParent: "/elsewhere/data", currentAllowed: ["/workspace/project"], adjacencyWarnings: [] },
  });
}

type Decide = Parameters<typeof ToolApprovalContent>[0]["onDecide"];

function renderCard(request: ApprovalRequest, props: { guide?: ApprovalHelpGuide; firstHelpEligible?: boolean; interactionLocked?: boolean } = {}) {
  const onDecide = vi.fn<Decide>();
  const card = (
    <ToolApprovalContent conversationLabel="conversation" open request={request} onDecide={onDecide}
      {...(props.firstHelpEligible === undefined ? {} : { firstHelpEligible: props.firstHelpEligible })}
      {...(props.interactionLocked === undefined ? {} : { interactionLocked: props.interactionLocked })} />
  );
  const view = render(props.guide ? <ApprovalHelpContext.Provider value={props.guide}>{card}</ApprovalHelpContext.Provider> : card);
  return { ...view, onDecide };
}

const helpToggle = () => screen.getByTestId("approval-help-toggle");
const openHelp = () => fireEvent.click(helpToggle());
const helpScopes = () => screen.queryAllByTestId("approval-help-scope").map((item) => item.getAttribute("data-choice"));
const scopeText = (choice: string) => screen.getAllByTestId("approval-help-scope").find((item) => item.getAttribute("data-choice") === choice)?.textContent ?? "";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ToolApprovalContent approval help", () => {
  it("is on every card, collapsed until asked, and explains the request, allow once and deny", () => {
    renderCard(exactRequest());
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("approval-help")).toBeNull();
    openHelp();
    expect(helpToggle()).toHaveAttribute("aria-expanded", "true");
    const help = screen.getByTestId("approval-help");
    expect(helpToggle()).toHaveAttribute("aria-controls", help.id);
    expect(help).toHaveTextContent(t("approvalHelp.request", { details: t("toolApprovalDialog.reviewDetails") }));
    expect(help).toHaveTextContent(t("approvalHelp.why"));
    expect(help).toHaveTextContent(t("approvalHelp.allowOnce"));
    expect(help).toHaveTextContent(t("approvalHelp.deny"));
    expect(screen.queryByTestId("approval-help-person-only")).toBeNull();
  });

  it("lists exactly the remembered choices an ordinary exact card offers, in the card's order", () => {
    renderCard(exactRequest());
    openHelp();
    expect(helpScopes()).toEqual(["deny-always", "allow-session", "allow-project", "allow-everywhere"]);
    // The card's own host-derived scope words, the same the line under the row shows for the selected choice.
    expect(scopeText("allow-project")).toContain(t("toolApprovalDialog.decisionAllowProject"));
    expect(scopeText("allow-project")).toContain(t("toolApprovalDialog.exactPersistentScope", { path: "project" }));
    expect(scopeText("allow-everywhere")).toContain(t("toolApprovalDialog.exactScopeEverywhere"));
    expect(scopeText("deny-always")).toContain(t("approvalHelp.scopeDenyAlways"));
    expect(screen.getByTestId("approval-help-middle-default"))
      .toHaveTextContent(t("approvalHelp.middleDefault", { choice: t("toolApprovalDialog.decisionAllowSession") }));
    expect(screen.queryByTestId("approval-help-no-memory")).toBeNull();
  });

  it("drops project and everywhere when the host keeps the answer to this conversation", () => {
    renderCard(shellRequest({ persistentAllowed: false }));
    openHelp();
    expect(helpScopes()).toEqual(["deny-always", "allow-session"]);
    expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSession"));
  });

  it("names a deny-always only when the card offers one", () => {
    renderCard(shellRequest({ denyAllowed: false }));
    openHelp();
    expect(helpScopes()).toEqual(["allow-session", "allow-project", "allow-everywhere"]);
    expect(scopeText("allow-project")).toContain(t("approvalHelp.scopeProject"));
    expect(scopeText("allow-everywhere")).toContain(t("approvalHelp.scopeEverywhere"));
  });

  it("suggests no remembered scope on a forced floor card that answers once", () => {
    renderCard(floorRequest(false));
    openHelp();
    expect(helpScopes()).toEqual([]);
    expect(screen.getByTestId("approval-help-no-memory")).toHaveTextContent(t("approvalHelp.noMemory"));
    expect(screen.getByTestId("approval-help-person-only")).toHaveTextContent(t("approvalHelp.personOnly"));
    expect(screen.queryByTestId("approval-help-why")).toBeNull();
    expect(screen.queryByTestId("approval-help-middle-default")).toBeNull();
  });

  it("suggests no remembered scope on a protected-path card the host answers once", () => {
    renderCard(exactRequest({
      id: "help-protected", reasonCode: "protected-path", reasonDetail: { protectedEntry: ".git" }, requireExplicit: true,
      allowedChoices: ["allow-once", "deny-once"], persistentAllowAllowed: false, exactRecordAllowed: false,
    }));
    openHelp();
    expect(helpScopes()).toEqual([]);
    expect(screen.getByTestId("approval-help-person-only")).toBeInTheDocument();
    expect(screen.queryByTestId("approval-help-why")).toBeNull();
  });

  it("calls a card person-only exactly for the host's floor reason codes", () => {
    const codes = ["protected-path", "critical-delete", "project-escape", "other-principal", "sandbox-unavailable", "shell-analysis-limit",
      "secret-read", "file-write", "shell-approval", "network-approval", "external-tool", "exfiltration-guardrail", "manual-rerun",
      "automation-paused", "review-required", "reviewer-human-required", "rule-analysis-ask", "rule-ask", "destination-rule-ask"];
    for (const reasonCode of codes) {
      const { unmount } = renderCard(exactRequest({ id: `help-${reasonCode}`, reasonCode }));
      openHelp();
      expect([reasonCode, screen.queryByTestId("approval-help-person-only") !== null])
        .toEqual([reasonCode, permissionFloorCode(reasonCode) !== undefined]);
      unmount();
    }
  });

  it("offers only the floor's own conversation waiver when the host does", () => {
    renderCard(floorRequest(true));
    openHelp();
    expect(helpScopes()).toEqual(["allow-session"]);
    expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSessionFloor"));
    expect(scopeText("allow-session")).not.toContain(t("approvalHelp.scopeSession"));
    expect(screen.getByTestId("approval-help-person-only")).toBeInTheDocument();
    expect(screen.queryByTestId("approval-help-why")).toBeNull();
  });

  it("explains a folder card's choices as folder grants", () => {
    renderCard(folderRequest());
    openHelp();
    expect(helpScopes()).toEqual(["deny-always", "allow-everywhere", "allow-session"]);
    expect(scopeText("allow-everywhere")).toContain(t("toolApprovalDialog.decisionAllowFolder"));
    expect(scopeText("allow-everywhere")).toContain(t("toolApprovalDialog.folderAddsProject"));
    expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSessionFolder"));
  });

  it("explains the Git Bash card's exact and prefix rules as project rules", () => {
    renderCard(shellRequest({ gitBashPrefixRule: "Bash(npm *)", denyAllowed: false }, { reasonCode: "sandbox-unavailable" }));
    openHelp();
    expect(helpScopes()).toEqual(["allow-project", "allow-everywhere"]);
    expect(scopeText("allow-project")).toContain(t("approvalHelp.scopeGitBashExact"));
    expect(scopeText("allow-everywhere")).toContain(t("approvalHelp.scopeGitBashPrefix"));
  });

  it("says an ask rule of the user's own sent the request to a person", () => {
    renderCard(exactRequest({ explicitAskRule: true, allowedChoices: ["allow-once", "allow-session", "deny-once"] }));
    openHelp();
    expect(screen.getByTestId("approval-help-ask-rule")).toHaveTextContent(t("approvalHelp.askRule"));
    expect(screen.queryByTestId("approval-help-why")).toBeNull();
    expect(helpScopes()).toEqual(["allow-session"]);
  });

  it("says a one-shot card remembers nothing", () => {
    renderCard(exactRequest({ allowedChoices: ["allow-once", "deny-once"], persistentAllowAllowed: false, exactRecordAllowed: false }));
    openHelp();
    expect(helpScopes()).toEqual([]);
    expect(screen.getByTestId("approval-help-no-memory")).toBeInTheDocument();
  });

  it("decides, records and moves keyboard focus exactly the same with the help open or closed", async () => {
    type Step = (panel: HTMLElement) => void | Promise<void>;
    const steps: Record<string, Step> = {
      keyA: (panel) => { fireEvent.keyDown(panel, { key: "a" }); },
      keyD: (panel) => { fireEvent.keyDown(panel, { key: "d" }); },
      escape: (panel) => { fireEvent.keyDown(panel, { key: "Escape" }); },
      keyAOnHelpToggle: () => { fireEvent.keyDown(helpToggle(), { key: "a" }); },
      keyDOnHelpToggle: () => { fireEvent.keyDown(helpToggle(), { key: "d" }); },
      arrows: (panel) => {
        const deny = screen.getByTestId(TEST_IDS.denyButton);
        deny.focus();
        fireEvent.keyDown(deny, { key: "ArrowRight" });
        fireEvent.keyDown(document.activeElement ?? panel, { key: "ArrowRight" });
        fireEvent.keyDown(document.activeElement ?? panel, { key: "ArrowRight" });
      },
      allowOnce: () => { fireEvent.click(screen.getByTestId(TEST_IDS.approveButton)); },
      deny: () => { fireEvent.click(screen.getByTestId(TEST_IDS.denyButton)); },
      middle: () => { fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton)); },
      project: () => { selectDecision("allow-project"); fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton)); },
      everywhere: () => { selectDecision("allow-everywhere"); fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton)); },
      denyAlways: () => { selectDecision("deny-always"); fireEvent.click(screen.getByTestId(TEST_IDS.denyButton)); },
    };
    const run = async (request: ApprovalRequest, withHelp: boolean) => {
      const log: unknown[] = [];
      for (const [name, step] of Object.entries(steps)) {
        const record = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("ave", { userApproval: { record } });
        const { onDecide, unmount } = renderCard(request);
        if (withHelp) openHelp();
        const panel = screen.getByTestId("tool-approval-panel");
        await step(panel);
        await act(async () => { await Promise.resolve(); });
        log.push({
          name,
          decided: onDecide.mock.calls,
          recorded: record.mock.calls,
          focused: document.activeElement?.getAttribute("data-testid") ?? null,
          selected: screen.getByTestId("approval-decision-bar").getAttribute("data-selected-choice"),
        });
        unmount();
        vi.unstubAllGlobals();
      }
      return log;
    };
    for (const request of [exactRequest(), shellRequest(), floorRequest(true)]) {
      const closed = await run(request, false);
      const open = await run(request, true);
      expect(JSON.stringify(open)).toBe(JSON.stringify(closed));
      expect(closed.some((entry) => (entry as { decided: unknown[] }).decided.length > 0)).toBe(true);
    }
  });

  it("opens itself on the first eligible card without moving focus, and claims the once for that request", () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    const claimFirstExpansion = vi.fn(() => true);
    renderCard(exactRequest(), { guide: { claimFirstExpansion }, firstHelpEligible: true });
    expect(claimFirstExpansion).toHaveBeenCalledWith("help-exact");
    expect(helpToggle()).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("stays closed, and claims nothing, on a card that is not eligible, locked, or whose claim is refused", () => {
    const claimFirstExpansion = vi.fn(() => true);
    const { unmount } = renderCard(exactRequest(), { guide: { claimFirstExpansion } });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    unmount();
    const locked = renderCard(exactRequest(), { guide: { claimFirstExpansion }, firstHelpEligible: true, interactionLocked: true });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    locked.unmount();
    expect(claimFirstExpansion).not.toHaveBeenCalled();
    renderCard(exactRequest(), { guide: { claimFirstExpansion: () => false }, firstHelpEligible: true });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("stays closed once the person closes the help it opened, even when the guide state changes", () => {
    const request = exactRequest();
    const onDecide = vi.fn();
    const card = (guide: ApprovalHelpGuide) => (
      <ApprovalHelpContext.Provider value={guide}>
        <ToolApprovalContent conversationLabel="conversation" open request={request} onDecide={onDecide} firstHelpEligible />
      </ApprovalHelpContext.Provider>
    );
    const { rerender } = render(card({ claimFirstExpansion: () => true }));
    expect(helpToggle()).toHaveAttribute("aria-expanded", "true");
    openHelp();
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    rerender(card({ claimFirstExpansion: () => true }));
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
  });
});
