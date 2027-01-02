import { testSurface } from "../../../../__tests__/support/approval-surface.js";
// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import "../../../../__tests__/vitest-approval-presentation.js";
import { captureShellWorkingDirectoryIdentity } from "../../../../permissions/shell-working-directory-identity.js";
import { createShellApprovalDirectory } from "../../../../permissions/host-shell-execution-permit.js";
import { buildHostShellExecutionPlan } from "../../../../permissions/host-shell-execution-plan.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionManager } from "../../../../permissions/permission-manager.js";
import { enforceMutatingEffects, runWithEffectGateContext } from "../../../../permissions/effect-enforcement.js";
import { HOST_PROVENANCE } from "../../../../permissions/decision-provenance.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import { selectDecision } from "./support/decision-bar.js";
import { ApprovalHelpContext } from "../../onboarding/approval-help-context.js";
import type { AutoTipControls } from "../../onboarding/auto-tip.js";
import { useOnboardingBlocker } from "../../../../components/ui/modal-presence.js";
import type { ApprovalRequest } from "../../types.js";
import { HOME_FOLDER_REFUSED, type ShellRuleApproval } from "../../../../shared/permissions-events.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { getLocale, loadLocaleMessages, setLocale, t } from "../../../../i18n/index.js";
import { en } from "../../../../i18n/messages/en.js";
import { ApprovalGate, approvalReasonFields, bindDestinationRuleAskDisplay } from "../../../../permissions/approval-gate.js";
import { bindPendingAnswerRequest, openPendingAnswerCard } from "../../../../permissions/pending-answer-policy.js";
import { decidePermission, SANDBOX_UNAVAILABLE_REASON, type PermissionFloorCode } from "../../../../permissions/decision-pipeline.js";
import { makeMockWebContents, sentApprovalCards } from "../../../../__tests__/test-helpers.js";
import { withSourceHostResources } from "../../../../__tests__/support/source-host-resources.js";
import { _resetAveHomePrivacyForTest, setAveHomeConfigurationRefusedAtBoot } from "../../../../shared/ave-home.js";
import { createDynamicTool } from "../../../../tools/base.js";
import { ToolExecutor } from "../../../../tools/executor.js";
import { ToolRegistry } from "../../../../tools/registry.js";
import { userPermissionContext } from "../../../../tools/__tests__/tool-context-fixture.js";

import { buildAppCommandCardApprover } from "../../../../main/local-api-server.js";
import { buildSingleFlightAgentActionApprover } from "../../../../permissions/agent-action-approver.js";

const EXACT_RULE = "Bash(npm test)";

withSourceHostResources();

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
    { id: "help-floor", humanOnlyFloor: true, requireExplicit: true, persistentAllowAllowed: false },
  );
}

function folderRequest(): ApprovalRequest {
  return exactRequest({
    id: "help-folder", kind: "out-of-allowed-dir", toolName: "read_file", toolCategory: "read", args: { path: "/elsewhere/data/a.txt" },
    outOfAllowedDir: { candidatePath: "/elsewhere/data/a.txt", suggestedParent: "/elsewhere/data", currentAllowed: ["/workspace/project"], adjacencyWarnings: [] },
  });
}

type Decide = Parameters<typeof ToolApprovalContent>[0]["onDecide"];

function CardWithBlocker({ enabled, ...props }: Parameters<typeof ToolApprovalContent>[0] & { enabled?: boolean }) {
  const owner = useRef(Symbol());
  useOnboardingBlocker(enabled === true, "decision", undefined, owner.current);
  return <ToolApprovalContent {...props} helpBlockerOwner={enabled ? owner.current : undefined} />;
}

function renderCard(request: ApprovalRequest, props: { guide?: AutoTipControls; firstHelpEligible?: boolean; interactionLocked?: boolean } = {}) {
  const onDecide = vi.fn<Decide>();
  const card = (
    <CardWithBlocker conversationLabel="conversation" open request={request} onDecide={onDecide}
      {...(props.firstHelpEligible === undefined ? {} : { enabled: props.firstHelpEligible })}
      {...(props.interactionLocked === undefined ? {} : { interactionLocked: props.interactionLocked })} />
  );
  const view = render(props.guide ? <ApprovalHelpContext.Provider value={props.guide}>{card}</ApprovalHelpContext.Provider> : card);
  return { ...view, onDecide };
}

const helpToggle = () => screen.getByTestId("approval-help-toggle");
const openHelp = () => fireEvent.click(helpToggle());
const helpScopes = () => screen.queryAllByTestId("approval-help-scope").map((item) => item.getAttribute("data-choice"));
const scopeText = (choice: string) => screen.getAllByTestId("approval-help-scope").find((item) => item.getAttribute("data-choice") === choice)?.textContent ?? "";

beforeEach(() => { vi.spyOn(document, "hasFocus").mockReturnValue(true); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ToolApprovalContent approval help", () => {
  it.each([true, false])("words a once-only destination ask only with the host binding (%s)", async (bound) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const request = {
      id: "destination", category: "tool", toolName: "browser_navigate", toolCategory: "network", source: "builtin",
      args: { url: "https://example.com" }, reason: "Review access", reasonCode: "destination-rule-ask", createdAt: 1,
      forceExplicit: true, durableApprovalRecordAllowed: false, allowedChoices: ["allow-once", "deny-once"],
    } satisfies Parameters<ApprovalGate["requestAndWait"]>[0];
    if (bound) bindDestinationRuleAskDisplay(request, gate);
    const pending = gate.requestAndWait(request);
    try {
      const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
      expect(card?.reasonCode).toBe(bound ? "destination-rule-ask" : undefined);
      expect(card?.explicitAskRule).toBeUndefined();
      expect(card?.allowedChoices).toEqual(["allow-once", "deny-once"]);
      if (!card) throw new Error("Expected destination approval card");
      renderCard(card);
      openHelp();
      expect(screen.getByTestId(bound ? "approval-help-ask-rule" : "approval-help-why")).toBeInTheDocument();
      expect(screen.getByTestId("approval-help-no-memory")).toBeInTheDocument();
    } finally {
      gate.disposeAll();
      await pending;
    }
  });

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
    expect(scopeText("allow-everywhere")).toContain("프로젝트에 저장한 거부는 그 프로젝트에서 여전히 우선합니다.");
    expect(scopeText("deny-always")).toContain(t("approvalHelp.scopeDenyAlways"));
    expect(screen.getByTestId("approval-help-middle-default"))
      .toHaveTextContent(t("approvalHelp.middleDefault", { choice: t("toolApprovalDialog.decisionAllowSession") }));
    expect(screen.queryByTestId("approval-help-no-memory")).toBeNull();
  });

  it("explains the origin shared across URLs in the site and Everywhere choices", () => {
    renderCard(exactRequest({
      toolName: "web_fetch", toolCategory: "network", args: { url: "https://example.com/docs?a=1" },
      approvalMemory: { kind: "key", key: "site", scope: { kind: "origin", origin: "https://example.com" } },
      runStage: { stageId: "stage", stageName: "Stage", runAllowOffered: true },
    }));
    openHelp();
    expect(scopeText("allow-session")).toContain("example.com 열기·가져오기를 다시 묻지 않습니다.");
    expect(scopeText("allow-everywhere")).toContain("https://example.com에 대한 이 요청을 모든 프로젝트에서 기억합니다.");
    expect(scopeText("allow-everywhere")).toContain("새 경로나 쿼리는 먼저 위험도를 확인하고");
    const hint = screen.getByTestId("allow-always-exact-scope");
    const site = t("toolApprovalDialog.siteAllowScope", { site: "example.com" });
    expect(hint).toHaveTextContent(site);
    for (const [choice, expected] of [
      ["deny-always", site],
      ["allow-session", site],
      ["allow-run", t("toolApprovalDialog.exactScopeRun")],
      ["allow-project", t("toolApprovalDialog.rememberScopeOrigin", { origin: "https://example.com", path: "project" })],
      ["allow-everywhere", t("toolApprovalDialog.rememberScopeOriginGlobal", { origin: "https://example.com" })],
    ] as const) {
      selectDecision(choice);
      expect(hint.textContent).toBe(expected);
    }
  });

  it("drops project and everywhere when the host keeps the answer to this conversation", () => {
    renderCard(shellRequest({ persistentAllowed: false }));
    openHelp();
    expect(helpScopes()).toEqual(["deny-always", "allow-session"]);
    expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSession"));
  });

  it.each([
    ["en", /read requests.*scripts.*click, submit forms and do other things on the page.*anywhere on the network.*stores in the browser except sign-in cookies marked as protected/i],
    ["ko", /읽기 요청.*스크립트.*클릭이나 양식 제출 같은 페이지 동작.*어디로든 정보를 보낼.*로그인 쿠키를 뺀.*저장 정보/],
  ] as const)("discloses the shared grant on the %s web_fetch conversation card", async (locale, disclosure) => {
    const prev = getLocale();
    try {
      await loadLocaleMessages(locale);
      setLocale(locale);
      renderCard(exactRequest({
        toolName: "web_fetch", toolCategory: "network", source: "builtin",
        args: { url: "https://example.com/docs" }, persistentApprovalCwd: undefined,
        approvalMemory: { kind: "key", key: "site", scope: { kind: "origin", origin: "https://example.com" } },
      }));
      expect(screen.getByTestId("allow-always-exact-scope").textContent).toMatch(disclosure);
    } finally {
      setLocale(prev);
    }
  });

  it("shows the conversation site hint when the card has no project scope", () => {
    renderCard(exactRequest({
      toolName: "web_fetch", toolCategory: "network", source: "builtin",
      args: { url: "https://example.com/docs" }, persistentApprovalCwd: undefined,
      approvalMemory: { kind: "key", key: "site", scope: { kind: "origin", origin: "https://example.com" } },
    }));
    expect(screen.getByTestId("allow-always-exact-scope")).toHaveTextContent(t("toolApprovalDialog.siteAllowScope", { site: "example.com" }));
  });

  it("names a deny-always only when the card offers one", () => {
    renderCard(shellRequest({ denyAllowed: false }));
    openHelp();
    expect(helpScopes()).toEqual(["allow-session", "allow-project", "allow-everywhere"]);
    expect(scopeText("allow-project")).toContain("이 프로젝트에서 일치하는 명령에 대한 허용 규칙을 저장합니다.");
    expect(scopeText("allow-everywhere")).toContain("모든 프로젝트에서 일치하는 명령에 대한 허용 규칙을 저장합니다.");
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
      id: "help-protected", humanOnlyFloor: true, reasonCode: "protected-path", reasonDetail: { protectedEntry: ".git" }, requireExplicit: true,
      allowedChoices: ["allow-once", "deny-once"], persistentAllowAllowed: false, exactRecordAllowed: false,
    }));
    openHelp();
    expect(helpScopes()).toEqual([]);
    expect(screen.getByTestId("approval-help-person-only")).toBeInTheDocument();
    expect(screen.queryByTestId("approval-help-why")).toBeNull();
  });

  it.each([
    { code: "protected-path", fileTarget: true },
    { code: "critical-delete", fileTarget: false },
    { code: "project-escape", fileTarget: true },
    { code: "other-principal", fileTarget: false },
    { code: "other-principal", fileTarget: false, externalContentNote: true },
    { code: "sandbox-unavailable", fileTarget: false, reason: SANDBOX_UNAVAILABLE_REASON },
    { code: "sandbox-unavailable", fileTarget: false, reason: t("shellExecution.gitBashHostApproval") },
    { code: "shell-analysis-limit", fileTarget: false },
  ] satisfies { code: PermissionFloorCode; fileTarget: boolean; externalContentNote?: boolean; reason?: string }[])(
    "shows human-only help for host floor $code (external note $externalContentNote, reason $reason)",
    async ({ code, fileTarget, externalContentNote, reason = "Host floor reason" }) => {
      const tool = fileTarget ? { name: "write_file", kind: "write" } as const
        : { name: externalContentNote ? "terminal_run" : "bash", kind: "shell" } as const;
      const pipelineRequest = { tool: { ...tool, source: "builtin" as const }, mode: "allow" as const, headless: false,
        floor: { code, reason } };
      const result = decidePermission(pipelineRequest);
      expect(result.outcome).toBe("ask-forced");
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc));
      const controller = new AbortController();
      const cwd = process.cwd();
      const command = "npm test";
      const plan = buildHostShellExecutionPlan({
        platform: process.platform, requestedSandbox: true,
        activeCapability: { kind: "none", platform: process.platform, confidence: "verified", reason: "No containment" },
      });
      const directory = tool.name === "bash" ? createShellApprovalDirectory({
        plan, planIdentity: plan.identity, toolName: tool.name, toolUseId: "floor-tool-use",
        command, requestedCwd: undefined, executionCwd: cwd, resolvedCwd: cwd,
        cwdIdentity: captureShellWorkingDirectoryIdentity(cwd), timeoutSeconds: 30,
        executionMode: "default", justification: undefined, runInBackground: false, allowedDirectories: [],
      }) : undefined;
      const opened = { decision: "ask" as const, forceModal: true, reason: result.reason, reasonCode: result.reasonCode, pipelineRequest, provenance: HOST_PROVENANCE };
      const cardBinding = openPendingAnswerCard(
        { getPolicyEpoch: () => "epoch", getPolicyContextEpoch: () => "context" },
        opened, () => opened, "stale-refused", { gate, requestId: "floor-card", action: "test", uses: [] },
      );
      const pending = gate.requestAndWait(bindPendingAnswerRequest({
        id: "floor-card", category: "tool", kind: "tool", toolName: tool.name, toolCategory: tool.kind, source: "builtin",
        args: fileTarget ? { path: "/workspace/project/notes.txt" } : { command, timeoutSeconds: 30 },
        ...(directory === undefined ? {} : { processCwd: { directory } }),
        ...(externalContentNote ? { sessionId: "conversation", durableApprovalRecordAllowed: false, hostTerminal: {
          tabId: "terminal", terminalSessionId: "terminal-session", sessionId: "conversation", shell: "bash",
          physicalCwd: cwd, cwdDevice: "1", cwdInode: "2", command, afterExternalContent: true,
        } } : {}),
        createdAt: 1, reason: result.reason, forceExplicit: true, abortSignal: controller.signal,
        ...approvalReasonFields({ ...result, pipelineRequest }, { fileTarget, ...(externalContentNote ? { externalContentNote } : {}) }),
      }, cardBinding));
      try {
        const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
        if (!card) throw new Error("The approval gate did not send a card");
        expect(card.humanOnlyFloor).toBe(true);
        if (externalContentNote) expect(card.hostTerminalAfterExternalContent).toBe(true);
        expect(card.reasonCode).toBe(externalContentNote || code === "sandbox-unavailable" && reason !== SANDBOX_UNAVAILABLE_REASON ? undefined : code);
        renderCard(card);
        openHelp();
        expect(screen.getByTestId("approval-help-person-only")).toHaveTextContent(t("approvalHelp.personOnly"));
        expect(screen.queryByTestId("approval-help-why")).toBeNull();
      } finally {
        controller.abort();
        await pending.finally(() => directory?.dispose());
      }
    },
  );

  it.each([
    { name: "manual rerun before an ask rule and saved approval", rerun: true, floor: false, expected: "manual-rerun" },
    { name: "floor before manual rerun", rerun: true, floor: true, expected: "person-only" },
    { name: "ask rule when only the display code claims a manual rerun", rerun: false, floor: false, expected: "ask-rule" },
  ])("explains $name from the host-bound decision in Allow mode", async ({ rerun, floor, expected }) => {
    const pipelineRequest = {
      tool: { name: "web_fetch", kind: "network", source: "builtin" } as const,
      mode: "allow" as const, headless: false, manualRerun: rerun,
      rules: { ask: "Ask rule", remembered: "Saved approval" },
      ...(floor ? { floor: { code: "other-principal" as const, reason: "Other principal" } } : {}),
    };
    const result = decidePermission(pipelineRequest);
    expect(result.reasonCode).toBe(floor ? "other-principal" : rerun ? "manual-rerun" : "rule-ask");
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const opened = { decision: "ask" as const, forceModal: result.outcome === "ask-forced" || result.reasonCode === "manual-rerun",
      reason: result.reason, reasonCode: result.reasonCode, pipelineRequest, provenance: HOST_PROVENANCE };
    const binding = openPendingAnswerCard(
      { getPolicyEpoch: () => "epoch", getPolicyContextEpoch: () => "context" },
      opened, () => opened, "stale-refused", { gate, requestId: "rerun-card", action: "test", uses: [] },
    );
    const callerDisplay = { reasonCode: "manual-rerun", manualRerunApproval: true };
    const pending = gate.requestAndWait(bindPendingAnswerRequest({
      id: "rerun-card", category: "tool", kind: "tool", toolName: "web_fetch", toolCategory: "network", source: "builtin",
      args: { url: "https://example.com" }, reason: result.reason, ...callerDisplay,
      createdAt: 1, ...(opened.forceModal ? { forceExplicit: true } : {}),
    }, binding));
    try {
      const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
      if (!card) throw new Error("The approval gate did not send a card");
      expect(card.humanOnlyFloor).toBe(floor ? true : undefined);
      expect(card.manualRerunApproval).toBe(expected === "manual-rerun" ? true : undefined);
      renderCard(card);
      openHelp();
      const copy = expected === "manual-rerun" ? "approvalHelp.manualRerun"
        : expected === "person-only" ? "approvalHelp.personOnly" : "approvalHelp.askRule";
      expect(screen.getByTestId(`approval-help-${expected}`)).toHaveTextContent(t(copy));
      if (expected === "manual-rerun") {
        expect(en["approvalHelp.manualRerun"]).toBe("You asked to run this again, so Ave asks you fresh; saved permissions don't answer it.");
      }
      for (const reason of ["manual-rerun", "person-only", "ask-rule", "why"]) {
        if (reason !== expected) expect(screen.queryByTestId(`approval-help-${reason}`)).toBeNull();
      }
    } finally {
      gate.disposeAll();
      await pending;
    }
  });

  it("explains the host's one-time app-control question without labeling generic agent actions", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const approve = buildSingleFlightAgentActionApprover(gate);
    const appControl = buildAppCommandCardApprover(approve);
    if (!approve || !appControl) throw new Error("Missing app-control approver");
    const action = appControl({
      card: {
        command: "conversation.archive",
        targets: [{ id: "conversation", title: "Notes", modifiedAt: "2026-01-01T00:00:00.000Z" }],
        consequence: { kind: "archive-conversation" },
      },
      origin: "cli",
    });
    try {
      await waitFor(() => expect(sentApprovalCards(wc)).toHaveLength(1));
      const [card] = sentApprovalCards<ApprovalRequest>(wc);
      if (!card) throw new Error("Missing app-control card");
      expect(card.humanOnlyFloor).toBe(true);
      const view = renderCard(card);
      openHelp();
      expect(screen.getByTestId("approval-help-person-only")).toHaveTextContent(t("approvalHelp.personOnly"));
      gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(wc));
      await expect(action).resolves.toMatchObject({ approved: true });
      view.unmount();

      const generic = approve({ toolName: "other_action", args: {}, reason: "Review change", trustOrigin: "user-keyboard" });
      await waitFor(() => expect(sentApprovalCards(wc)).toHaveLength(2));
      const [, genericCard] = sentApprovalCards<ApprovalRequest>(wc);
      if (!genericCard) throw new Error("Missing agent-action card");
      renderCard(genericCard);
      openHelp();
      expect(screen.getByTestId("approval-help-why")).toHaveTextContent(t("approvalHelp.why"));
      gate.disposeAll();
      await generic;
    } finally {
      gate.disposeAll();
      await action;
    }
  });

  it("explains the floor on an actual plugin effect card in Allow mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-help-effect-"));
    const permissionManager = new PermissionManager(join(dir, "policy.json"));
    permissionManager.setMode("allow");
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const write = vi.fn(async (_path: string) => undefined);
    const api = enforceMutatingEffects({ storage: { write } }, {
      pluginId: "fixture", approvalGate: gate, permissionManager, resolveStoragePath: (path) => join(dir, path), assertActive: () => {},
    });
    const action = runWithEffectGateContext({
      headless: false, toolName: "plugin_tool",
      permissionContext: { floor: { code: "other-principal", reason: "A different principal owns this surface." } },
    }, () => api.storage.write("entry.txt"));
    const settled = action.catch((error: unknown) => error);
    try {
      let card: ApprovalRequest | undefined;
      await waitFor(() => {
        card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
        expect(card).toMatchObject({ kind: "agent-action", humanOnlyFloor: true });
      });
      if (!card) throw new Error("The approval gate did not send the effect card");
      renderCard(card);
      openHelp();
      expect(screen.getByTestId("approval-help-person-only")).toHaveTextContent(t("approvalHelp.personOnly"));
      expect(screen.queryByTestId("approval-help-why")).toBeNull();
      expect(write).not.toHaveBeenCalled();
      gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(wc));
      await action;
      expect(write).toHaveBeenCalledOnce();
    } finally {
      gate.disposeAll();
      await settled;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not infer a floor from a display reason or a waiver flag", () => {
    renderCard(shellRequest({ floorSessionOnly: true }, { reasonCode: "sandbox-unavailable" }));
    openHelp();
    expect(screen.getByTestId("approval-help-why")).toBeInTheDocument();
    expect(screen.queryByTestId("approval-help-person-only")).toBeNull();
  });

  it("offers only the floor's own conversation waiver when the host does", () => {
    renderCard(floorRequest(true));
    openHelp();
    expect(helpScopes()).toEqual(["allow-session"]);
    expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSessionFloor"));
    expect(screen.getByTestId("approval-help")).not.toHaveTextContent(/menus beside|menu beside Deny/i);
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
    expect(screen.getByTestId(TEST_IDS.approvalReviewDetails)).toHaveTextContent(t("toolApprovalDialog.folderAddsProject"));
    expect(screen.queryByTestId("allow-always-exact-scope")).toBeNull();
    expect(scopeText("deny-always")).toContain(t("approvalHelp.scopeDenyAlways"));
    expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSessionFolder"));
  });

  it("describes the saved rules on an unflagged shell card", () => {
    renderCard(shellRequest());
    openHelp();
    expect(scopeText("allow-project")).toContain(t("approvalHelp.scopeShellProject"));
    expect(scopeText("allow-everywhere")).toContain(t("approvalHelp.scopeShellEverywhere"));
    expect(scopeText("deny-always")).toContain(t("approvalHelp.scopeDenyAlways"));
  });

  it.each(["allow-everywhere", "deny-always"] as const)("explains and executes the one-time folder answer for %s when home is refused", async (choice) => {
    const deny = choice === "deny-always";
    const record = vi.fn().mockResolvedValue({ ok: false, error: HOME_FOLDER_REFUSED });
    vi.stubGlobal("ave", { userApproval: { record } });
    const root = mkdtempSync(join(tmpdir(), "ave-approval-help-folder-"));
    const home = join(root, "home");
    const outside = join(root, "outside");
    const path = join(outside, "notes.md");
    mkdirSync(home);
    mkdirSync(outside);
    vi.stubEnv("AVE_HOME", home);
    setAveHomeConfigurationRefusedAtBoot(home);
    const registry = new ToolRegistry();
    const write = vi.fn(async (input: unknown) => {
      writeFileSync((input as { path: string }).path, "Approved write");
      return { output: "ok", isError: false };
    });
    registry.register(createDynamicTool({
      name: "write_file", description: "Writes a file.", source: "builtin", category: "write",
      pathFields: ["path"], isReadOnly: () => false,
      jsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: write,
    }));
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const allowDirectory = vi.fn(async (folder: string) => [folder]);
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
    const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, undefined, undefined,
      () => ({ allowDirectory, denyDirectory: vi.fn(async () => []) }));
    const pending = executor.executeAll([{ id: "outside-write", name: "write_file", input: { path } }], {
      sessionId: "outside-write-session", permissionContext: userPermissionContext(),
    });
    try {
      const card = await waitFor(() => {
        const sent = sentApprovalCards<ApprovalRequest>(wc).at(-1);
        if (!sent) throw new Error("Expected a folder approval card");
        return sent;
      });
      expect(card).toMatchObject({ homeFolderRefused: true, outOfAllowedDir: { suggestedParent: expect.any(String) } });
      const onDecide = vi.fn<Decide>((choice, rememberPattern) => gate.resolve(card.id, {
        requestId: card.id, choice, rememberPattern, nonce: card.nonce, hmac: card.hmac,
      }));
      render(<ToolApprovalContent conversationLabel="conversation" open request={card} onDecide={onDecide} />);
      openHelp();
      expect.soft(scopeText(choice)).toContain(deny ? "이번 한 번만 거부합니다." : "이번 한 번만 허용합니다.");
      expect.soft(scopeText(choice)).toContain("이 선택을 저장하지 않습니다.");
      expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSessionFolder"));
      selectDecision(choice);
      const outcome = scopeText(choice).split(" · ").at(-1);
      const details = screen.getByTestId(TEST_IDS.approvalReviewDetails);
      fireEvent.click(screen.getByText(t("toolApprovalDialog.reviewDetails")));
      expect.soft(details).toHaveTextContent(outcome ?? "");
      expect.soft(screen.queryByTestId(deny ? "approval-refused-deny-scope" : "allow-always-exact-scope")).toHaveTextContent(outcome ?? "");
      if (!deny) {
        expect.soft(screen.getByTestId("approval-folder-project-hint")).toHaveTextContent(outcome ?? "");
        fireEvent.focus(screen.getByTestId(TEST_IDS.allowSessionButton));
        expect.soft(screen.getByTestId("approval-decision-target")).toHaveTextContent(t("dockedApprovalCard.ifAllowedOnce", { path }));
      }
      fireEvent.click(screen.getByTestId(deny ? TEST_IDS.denyButton : TEST_IDS.allowSessionButton));
      if (deny) {
        await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith("deny-once"));
        expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: "deny", scope: "persistent" }));
        expect((await pending)[0]?.is_error).toBe(true);
        expect(write).not.toHaveBeenCalled();
      } else {
        expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined);
        expect(record).not.toHaveBeenCalled();
        expect((await pending)[0]?.is_error).toBeUndefined();
        expect(write).toHaveBeenCalledOnce();
        expect(readFileSync(path, "utf8")).toBe("Approved write");
      }
      expect(allowDirectory).not.toHaveBeenCalled();
    } finally {
      gate.disposeAll();
      await pending;
      _resetAveHomePrivacyForTest();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe.each(["exact", "shell"] as const)("refused-home %s Help", (variant) => {
    it.each(["allow-project", "allow-everywhere", "deny-always"] as const)("explains and answers %s once", async (choice) => {
      const overrides = { homeFolderRefused: true, runStage: { stageId: "stage", stageName: "Stage", runAllowOffered: true } } as const;
      const record = vi.fn().mockResolvedValue({ ok: false, error: HOME_FOLDER_REFUSED });
      vi.stubGlobal("ave", { userApproval: { record } });
      const { onDecide } = renderCard(variant === "exact" ? exactRequest(overrides) : shellRequest({}, overrides));
      const deny = choice === "deny-always";
      openHelp();
      expect.soft(scopeText(choice)).toContain(deny ? "이번 한 번만 거부합니다." : "이번 한 번만 허용합니다.");
      expect.soft(scopeText(choice)).toContain("이 선택을 저장하지 않습니다.");
      expect(scopeText("allow-session")).toContain(t("approvalHelp.scopeSession"));
      if (variant === "exact") expect(scopeText("allow-run")).toContain(t("toolApprovalDialog.exactScopeRun"));
      selectDecision(choice);
      const outcome = scopeText(choice).split(" · ").at(-1);
      const details = screen.getByTestId(TEST_IDS.approvalReviewDetails);
      fireEvent.click(screen.getByText(t("toolApprovalDialog.reviewDetails")));
      expect.soft(details).toHaveTextContent(outcome ?? "");
      expect.soft(screen.queryByTestId(deny ? "approval-refused-deny-scope" : "allow-always-exact-scope")).toHaveTextContent(outcome ?? "");
      expect.soft(details.querySelector('[data-testid="approval-remember-folder"]')).toBeNull();
      expect.soft(details.querySelector('[data-testid="approval-remember-tools"]')).toBeNull();
      fireEvent.click(screen.getByTestId(deny ? TEST_IDS.denyButton : TEST_IDS.allowSessionButton));
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        decision: deny ? "deny" : "allow",
        scope: variant === "exact" && choice === "allow-everywhere" ? "global" : "persistent",
        ...(variant === "shell" ? { rule: expect.objectContaining({ scope: choice === "allow-project" ? "project" : "always" }) } : {}),
      }));
      await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith(...(deny ? ["deny-once"] as const : ["allow-once", undefined] as const)));
    });
  });

  it("explains the Git Bash card's exact and prefix rules as project rules", () => {
    renderCard(shellRequest({ exactRule: "GitBash(npm test)", gitBashPrefixRule: "GitBashPrefix(npm)", denyAllowed: false }, { reasonCode: "sandbox-unavailable" }));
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
        expect(screen.getByTestId(TEST_IDS.allowSessionButton)).toHaveFocus();
        fireEvent.keyDown(document.activeElement ?? panel, { key: "ArrowRight" });
        expect(screen.getByTestId(TEST_IDS.approveButton)).toHaveFocus();
        fireEvent.keyDown(document.activeElement ?? panel, { key: "ArrowRight" });
        expect(deny).toHaveFocus();
      },
      allowOnce: () => { fireEvent.click(screen.getByTestId(TEST_IDS.approveButton)); },
      deny: () => { fireEvent.click(screen.getByTestId(TEST_IDS.denyButton)); },
      middle: () => { fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton)); },
      project: () => { selectDecision("allow-project"); fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton)); },
      everywhere: () => { selectDecision("allow-everywhere"); fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton)); },
      denyAlways: () => { selectDecision("deny-always"); fireEvent.click(screen.getByTestId(TEST_IDS.denyButton)); },
    };
    const run = async (request: ApprovalRequest, withHelp: boolean) => {
      const log = [];
      for (const [name, step] of Object.entries(steps)) {
        const record = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("ave", { userApproval: { record } });
        const { onDecide, unmount } = renderCard(request);
        if (withHelp) openHelp();
        const panel = screen.getByTestId("tool-approval-panel");
        const keyboardTarget = name.endsWith("OnHelpToggle") ? helpToggle() : panel;
        keyboardTarget.focus();
        await step(panel);
        if (name.startsWith("key") || name === "escape") expect(keyboardTarget).toHaveFocus();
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
      expect(open).toEqual(closed);
      const entries = Object.fromEntries(closed.map(({ name, ...entry }) => [name, entry]));
      for (const action of ["keyA", "keyAOnHelpToggle", "allowOnce"]) {
        expect(entries[action]?.decided).toEqual([["allow-once", undefined]]);
      }
      for (const action of ["keyD", "keyDOnHelpToggle", "deny"]) {
        expect(entries[action]?.decided).toEqual([["deny-once"]]);
      }
      expect(entries.escape?.decided).toEqual(request.requireExplicit ? [] : [["deny-once"]]);
      expect(entries.arrows?.decided).toEqual([]);
      for (const action of ["keyA", "keyAOnHelpToggle", "keyD", "keyDOnHelpToggle", "escape", "arrows", "allowOnce", "deny"]) {
        expect(entries[action]?.recorded).toEqual([]);
      }
      expect(entries.arrows?.focused).toBe(TEST_IDS.denyButton);

      const record = (decision: "allow" | "deny", scope: string, ruleScope?: string) => [[{
        requestId: request.id, toolName: request.toolName, args: JSON.stringify(request.args),
        source: request.source, decision, scope, verdictAtApproval: "medium", nlJustification: null,
        trustOrigin: request.trustOrigin, approvalCacheKey: request.approvalCacheKey,
        ...(ruleScope === undefined ? {} : { rule: { action: decision, scope: ruleScope } }),
      }]];
      const shell = request.shellRule !== undefined;
      expect(entries.middle?.decided).toEqual([[shell ? "allow-once" : "allow-session", undefined]]);
      expect(entries.middle?.recorded).toEqual(record("allow", "session", shell ? "session" : undefined));
      if (request.humanOnlyFloor) {
        for (const action of ["project", "everywhere", "denyAlways"]) {
          // A refused selection leaves the active slot on its default choice.
          expect(entries[action]?.decided).toEqual(action === "denyAlways" ? [["deny-once"]] : [["allow-once", undefined]]);
          expect(entries[action]?.recorded).toEqual(action === "denyAlways" ? [] : record("allow", "session", "session"));
        }
      } else {
        expect(entries.project?.decided).toEqual([[shell ? "allow-once" : "allow-always", undefined]]);
        expect(entries.project?.recorded).toEqual(record("allow", "persistent", shell ? "project" : undefined));
        expect(entries.everywhere?.decided).toEqual([[shell ? "allow-once" : "allow-always", undefined]]);
        expect(entries.everywhere?.recorded).toEqual(record("allow", shell ? "persistent" : "global", shell ? "always" : undefined));
        expect(entries.denyAlways?.decided).toEqual([["deny-once"]]);
        expect(entries.denyAlways?.recorded).toEqual(record("deny", "persistent", shell ? "always" : undefined));
      }
    }
  });

  it("opens itself on the first eligible card without moving focus, and claims the once for that request", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    const claim = vi.fn(async () => ({ token: "help-token" }));
    renderCard(exactRequest(), { guide: { claim, ackShown: () => {}, release: () => {}, revision: 0 }, firstHelpEligible: true });
    expect(claim).toHaveBeenCalledWith("approval-card-v1");
    await waitFor(() => expect(helpToggle()).toHaveAttribute("aria-expanded", "true"));
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("stays closed, and claims nothing, on a card that is not eligible, locked, or whose claim is refused", () => {
    const claim = vi.fn(async () => ({ token: "help-token" }));
    const { unmount } = renderCard(exactRequest(), { guide: { claim, ackShown: () => {}, release: () => {}, revision: 0 } });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    unmount();
    const locked = renderCard(exactRequest(), { guide: { claim, ackShown: () => {}, release: () => {}, revision: 0 }, firstHelpEligible: true, interactionLocked: true });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    locked.unmount();
    expect(claim).not.toHaveBeenCalled();
    renderCard(exactRequest(), { guide: { claim: async () => "budget-reserved", ackShown: () => {}, release: () => {}, revision: 0 }, firstHelpEligible: true });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("is open in the first paint when the claim is expected to be granted, and stays so when it is refused", async () => {
    const ackShown = vi.fn();
    const claim = vi.fn(async () => "budget-reserved" as const);
    renderCard(exactRequest(), { guide: { claim, ackShown, release: () => {}, expectsGrant: () => true, revision: 0 }, firstHelpEligible: true });
    expect(helpToggle()).toHaveAttribute("aria-expanded", "true");
    await act(async () => {});
    expect(claim).toHaveBeenCalledTimes(1);
    expect(helpToggle()).toHaveAttribute("aria-expanded", "true");
    expect(ackShown).not.toHaveBeenCalled();
  });

  it("stays closed once the person closes the help it opened, even when the guide state changes", async () => {
    const request = exactRequest();
    const onDecide = vi.fn();
    const card = (guide: AutoTipControls) => (
      <ApprovalHelpContext.Provider value={guide}>
        <CardWithBlocker conversationLabel="conversation" open request={request} onDecide={onDecide} enabled />
      </ApprovalHelpContext.Provider>
    );
    const { rerender } = render(card({ claim: async () => ({ token: "help-token" }), ackShown: () => {}, release: () => {}, revision: 0 }));
    await waitFor(() => expect(helpToggle()).toHaveAttribute("aria-expanded", "true"));
    openHelp();
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
    rerender(card({ claim: async () => ({ token: "help-token" }), ackShown: () => {}, release: () => {}, revision: 0 }));
    expect(helpToggle()).toHaveAttribute("aria-expanded", "false");
  });
});
