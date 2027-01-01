/** ApprovalDock unit tests. The route-independent dock floats at the route canvas bottom and
 * never portals or applies modal semantics. Security and durable-decision assertions stay colocated. */
import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { act, render, fireEvent, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { ApprovalDock, ApprovalLaneCard, blockingSurfaceCovers, unattributedRequestLabel, unheldConversationName, useUnheldConversationName } from "../components/permissions/ApprovalDock.js";
import { FloatingRightLane } from "../components/FloatingRightLane.js";
import { QuestionOverlay } from "../components/QuestionOverlay.js";
import { makeMockAveApi } from "../../../../test/renderer/mock-ave-api.js";
import type { ApprovalRequest, PermissionEvaluationContext } from "../types.js";
import { t, getLocale, setLocale } from "../../../i18n/runtime.js";
import { PERMISSION_REVIEWER_FRAMEWORK_VERSION } from "../../../shared/permission-reviewer-framework.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";
import { HOME_FOLDER_REFUSED } from "../../../shared/permissions-events.js";
import { ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../hooks/use-approval.js";
import { openDecisionMenu } from "../components/__tests__/support/decision-bar.js";
import { getOnboardingBlockerCount } from "../../../components/ui/modal-presence.js";

const waitForApprovalArming = () => new Promise<void>((resolve) => setTimeout(resolve, 500));

function makeEvaluationContext(overrides: Partial<PermissionEvaluationContext> = {}): PermissionEvaluationContext {
  return {
    version: "permission-evaluation-context/v1",
    reviewerFrameworkVersion: PERMISSION_REVIEWER_FRAMEWORK_VERSION,
    policyMode: "auto",
    headless: false,
    source: "builtin",
    category: "shell",
    trustOrigin: "user-keyboard",
    executionCwd: "C:\\workspace\\ave",
    allowedDirectories: ["C:\\workspace\\ave", "C:\\tmp"],
    pathFields: ["path"],
    targetFilePaths: ["C:\\workspace\\ave\\README.md"],
    sensitivePathsAdjacent: [],
    ...overrides,
  };
}

function makeRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "req-1",
    category: "tool",
    toolName: "read_file",
    toolCategory: "read",
    args: { path: "/tmp/test.txt" },
    reason: "파일 읽기 요청",
    createdAt: Date.now(),
    requireExplicit: false,
    ...overrides,
  };
}

describe("ApprovalDock", () => {
  // ToolApprovalContent persists an exact allow before resolving the gate. Without this mock the card correctly
  // stays open with a save error. vi.stubGlobal is used so the outer afterEach's vi.unstubAllGlobals() handles cleanup.
  beforeEach(() => {
    vi.stubGlobal("ave", {
      userApproval: {
        record: vi.fn().mockResolvedValue({ ok: true }),
        revokeByKey: vi.fn().mockResolvedValue({ ok: true }),
        list: vi.fn().mockResolvedValue([]),
      },
    });
  });

  it("preserves lane approval height and scrolls the whole card in a very narrow pane", () => {
    const { container } = render(
      <FloatingRightLane>
        <ApprovalLaneCard conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />
      </FloatingRightLane>,
    );
    const lane = container.querySelector<HTMLElement>('[data-testid="floating-right-lane"]')!;
    const approval = container.querySelector<HTMLElement>('[data-testid="approval-lane-card"]')!;
    const panel = approval.querySelector<HTMLElement>('[data-testid="tool-approval-panel"]')!;
    const body = approval.querySelector<HTMLElement>('[data-testid="tool-approval-card"] > section')!;
    const actions = approval.querySelector<HTMLElement>('[data-testid="approval-decision-actions"]')!;
    expect(lane.classList.contains("@container")).toBe(true);
    expect(lane.classList.contains("[&>*]:shrink-0")).toBe(true);
    expect(approval.classList.contains("max-h-[min(100%,60dvh,28rem)]")).toBe(true);
    expect(approval.classList.contains("@max-[14rem]:max-h-[min(60dvh,28rem)]")).toBe(true);
    // At any width a lane height shorter than the header and footer lets the footer overflow into the lane card's scroll instead of clipping it.
    expect(approval.classList.contains("overflow-y-auto")).toBe(true);
    expect(panel.classList.contains("overflow-hidden")).toBe(false);
    expect(panel.classList.contains("@max-[14rem]:flex-none")).toBe(true);
    expect(body.classList.contains("@max-[14rem]:overscroll-auto")).toBe(true);
    expect(actions.classList.contains("@max-[14rem]:grid-cols-1")).toBe(true);
  });

  it.each([
    { frame: "dock", Frame: ApprovalDock, locale: "en" },
    { frame: "dock", Frame: ApprovalDock, locale: "ko" },
    { frame: "lane", Frame: ApprovalLaneCard, locale: "en" },
    { frame: "lane", Frame: ApprovalLaneCard, locale: "ko" },
  ] as const)("renders one action heading and primary evidence in the $frame frame ($locale)", ({ Frame, locale }) => {
    const previous = getLocale();
    setLocale(locale);
    const request = makeRequest({ source: "builtin", toolName: "bash", toolCategory: "shell", args: { command: "printf ready" },
      allowedChoices: ["allow-once", "deny-once"], exactRecordAllowed: false, persistentAllowAllowed: false });
    const shown = render(<Frame conversationLabel="conversation" queue={[request]} onDecide={vi.fn()} />);
    try {
      expect(shown.getAllByRole("heading", { name: t("toolApprovalDialog.commandActionTitle") })).toHaveLength(1);
      expect(shown.getByTestId("approval-action-primary")).toHaveTextContent("printf ready");
    } finally { shown.unmount(); setLocale(previous); }
  });

  it.each(["en", "ko"] as const)("renders attributed site cards without raw keys or repeated headings in %s", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    const cards = ["First page reader", "Second page reader"].map((title, index) => makeRequest({
      id: `site-${index}`, source: "builtin", toolName: "browser_navigate", browserSite: "https://en.wikipedia.org:443",
      requestingAgentTitle: title, args: { url: "https://en.wikipedia.org/" }, allowedChoices: ["allow-once", "deny-once"],
    }));
    const decide = vi.fn();
    const shown = render(<ApprovalDock conversationLabel="Parent task" queue={cards} onDecide={decide} />);
    try {
      const title = t("toolApprovalDialog.siteTitle", { origin: "https://en.wikipedia.org" });
      expect(shown.getAllByRole("heading", { name: title })).toHaveLength(1);
      expect(shown.container.textContent).not.toContain(":443");
      expect(shown.container.textContent).not.toMatch(/toolApprovalDialog\./);
      expect(shown.getByText(t("toolApprovalDialog.requestingAgent", { title: "First page reader" }))).toBeInTheDocument();
      expect(shown.getByText("Parent task")).toBeInTheDocument();
      fireEvent.click(shown.getByRole("button", { name: t("toolApprovalDialog.siteAllow") }));
      expect(decide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { browserSiteChoice: "this-site" });
      shown.rerender(<ApprovalDock conversationLabel="Parent task" queue={cards.slice(1)} onDecide={decide} />);
      expect(shown.getByText(t("toolApprovalDialog.requestingAgent", { title: "Second page reader" }))).toBeInTheDocument();
      expect(shown.getByRole("button", { name: t("toolApprovalDialog.decisionDeny") })).toBeEnabled();
      expect(decide).toHaveBeenCalledOnce();
    } finally { shown.unmount(); setLocale(previous); }
  });

  it.each(["en", "ko"] as const)("frames a builtin sub-agent approval as the action in %s", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    const request = makeRequest({ source: "builtin", toolName: "agent_spawn", toolCategory: "write", args: { title: "Read two pages" },
      exactRecordAllowed: false, persistentAllowAllowed: false, allowedChoices: ["allow-once", "deny-once"] });
    const decide = vi.fn();
    const shown = render(<ApprovalDock conversationLabel="conversation" queue={[request]} onDecide={decide} />);
    try {
      expect(shown.getByRole("heading", { level: 2, name: t("toolApprovalDialog.spawnActionTitle", { title: "Read two pages" }) })).toBeInTheDocument();
      expect(shown.queryByRole("heading", { name: t("toolApprovalDialog.toolApprovalTitle") })).toBeNull();
      expect(shown.getByTestId("approval-tool-identity")).toHaveTextContent("agent_spawn");
      expect(shown.queryByTestId("approval-remember-selector")).toBeNull();
      expect(decide).not.toHaveBeenCalled();
    } finally { shown.unmount(); setLocale(previous); }
  });

  it("renders without crashing with empty queue", () => {
    const { container } = render(
      <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />,
    );
    expect(container).toBeTruthy();
  });

  it("identifies a covered conversation and offers a return action", () => {
    const onOpenConversation = vi.fn();
    const label = t("approvalAttribution.paneConversation", { title: "그래 두개 진행해보자" });
    const { getByRole, getAllByText } = render(
      <ApprovalDock conversationLabel={label} onOpenConversation={onOpenConversation}
        queue={[makeRequest()]} onDecide={vi.fn()} />,
    );
    expect(getAllByText(label).length).toBeGreaterThan(0);
    expect(label).toContain("현재 화면 뒤에 있는 대화의 요청");
    fireEvent.click(getByRole("button", { name: t("approvalAttribution.returnToConversation") }));
    expect(onOpenConversation).toHaveBeenCalledOnce();
  });

  it("renders one named non-modal approval dock with request identity", async () => {
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("read_file");
      expect(document.body.querySelector('[data-testid="approval-tool-identity"]'))
        .toHaveTextContent("read_file");
      expect(document.body.textContent).toContain("읽기");
      expect(document.body.textContent).toContain("읽기 판단근거");
    });
    const dock = document.body.querySelector(testIdSelector(TEST_IDS.approvalDock));
    expect(dock?.getAttribute("role")).toBe("region");
    expect(dock?.getAttribute("aria-modal")).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(dock?.getAttribute("data-approval-request-id")).toBe("req-1");
    expect(dock?.getAttribute("data-approval-tool-name")).toBe("read_file");
    expect(dock?.getAttribute("data-approval-args")).toBe('{"path":"/tmp/test.txt"}');
  });

  it("names plugin tool use in the approval heading", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[
          makeRequest({
            category: "agent-action",
            kind: "agent-action",
            toolName: "sample_plugin_decide_approval_with_host",
            toolCategory: "meta",
            source: "plugin",
            sourcePluginId: "sample-plugin",
            approvalScope: "agent_external_api_call",
          }),
        ]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("sample-plugin의 'sample_plugin_decide_approval_with_host' 도구를 사용해도 될까요?");
      expect(document.body.textContent).toContain("sample_plugin_decide_approval_with_host");
      expect(document.body.textContent).toContain("sample-plugin");
      expect(document.body.textContent).toContain("agent_external_api_call");
    });
  });

  it("warns when approval trust origin is missing", async () => {
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("출처 미확인");
      expect(document.body.textContent).toContain("사용자 직접 입력이 아니라");
    });
  });

  it("calls onDecide when 허용 button clicked", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("read_file");
    });
    const allowBtn = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton));
    expect(allowBtn).toBeTruthy();
    fireEvent.click(allowBtn!);
    expect(onDecide).toHaveBeenCalled();
    expect(onDecide.mock.calls[0]?.[0]).toMatch(/allow/);
  });

  it.each(["ok{Enter}", "yeah d"])("drops what the user keeps typing (%s) once the card stands over the draft, and gives the draft back", async (keys) => {
    const onDecide = vi.fn();
    const tree = (queue: ApprovalRequest[]) => (
      <main data-approval-scope>
        <div data-composer-placement="bottom"><textarea aria-label="Draft" /></div>
        <ApprovalDock conversationLabel="conversation" queue={queue} onDecide={onDecide} />
      </main>
    );
    const user = userEvent.setup();
    const { getByRole, getByTestId, rerender } = render(tree([]));
    const draft = getByRole("textbox", { name: "Draft" });
    await user.click(draft);
    await user.keyboard(keys.charAt(0));
    rerender(tree([makeRequest()]));
    const dock = getByTestId(TEST_IDS.approvalDock);
    expect(dock).toHaveFocus();
    // Someone who types on past the arming delay still answers nothing, nor does the next card in the queue.
    await waitForApprovalArming();
    await user.keyboard(keys.slice(1));
    rerender(tree([makeRequest({ id: "req-typed-over" })]));
    await waitForApprovalArming();
    await user.keyboard(keys.slice(1));
    expect(onDecide).not.toHaveBeenCalled();
    await user.tab();
    expect(dock.contains(document.activeElement)).toBe(true);
    expect(dock).not.toHaveFocus();
    rerender(tree([]));
    await waitFor(() => expect(draft).toHaveFocus());
    expect((draft as HTMLTextAreaElement).value).toBe(keys.charAt(0));
  });

  it.each(["{Enter}", " ", "a", "d", "{Escape}"])("blocks %s inside the card during arming", async (keys) => {
    const onDecide = vi.fn();
    const user = userEvent.setup();
    const { getByTestId } = render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />,
    );
    const reject = getByTestId(TEST_IDS.denyButton);
    reject.focus();
    await user.keyboard(keys);
    expect(onDecide).not.toHaveBeenCalled();
    await user.click(reject);
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("deny-once", undefined);
  });

  it("requires a fresh keydown after arming", async () => {
    const onDecide = vi.fn();
    const user = userEvent.setup();
    const { getByTestId } = render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />,
    );
    const reject = getByTestId(TEST_IDS.denyButton);
    reject.focus();
    const earlyKey = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    await user.keyboard("[Space>]");
    await waitForApprovalArming();
    await user.keyboard("[/Space]");
    fireEvent(reject, earlyKey);
    expect(earlyKey.defaultPrevented).toBe(true);
    fireEvent.keyDown(reject, { key: "a", repeat: true });
    expect(onDecide).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("deny-once", undefined);
    onDecide.mockClear();
    await user.keyboard(" ");
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("deny-once", undefined);
  });

  it("arms the modified Enter shortcut only for focus inside the card", async () => {
    const onDecide = vi.fn();
    const { getByRole, getByTestId } = render(
      <>
        <textarea aria-label="Draft" />
        <ApprovalDock conversationLabel="conversation" queue={[makeRequest({ userOwnedSurface: "browser" })]} onDecide={onDecide} />
      </>,
    );
    const draft = getByRole("textbox", { name: "Draft" });
    const confirm = getByTestId("user-owned-surface-confirm");
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Enter", ctrlKey: true });
    expect(onDecide).not.toHaveBeenCalled();

    await waitForApprovalArming();
    draft.focus();
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(confirm, { key: "Enter", ctrlKey: true });
    expect(onDecide).not.toHaveBeenCalled();

    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Enter", ctrlKey: true });
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { userOwnedSurfaceChoice: "ask" });
  });

  it("does not convert Enter on a focused deny button into allow-once", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest({
        toolName: "bash",
        toolCategory: "shell",
        reviewerVerdict: { level: "low", reason: "test fixture — exercise A/D shortcut path, not R-4 HIGH NL gate" },
      })]} onDecide={onDecide} />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("bash");
    });

    const denyBtn = Array.from(document.body.querySelectorAll("button")).find(
      (button) => button.textContent === "거부",
    );
    expect(denyBtn).toBeTruthy();
    denyBtn!.focus();
    fireEvent.keyDown(denyBtn!, { key: "Enter", code: "Enter" });
    expect(onDecide).not.toHaveBeenCalledWith("allow-once", undefined);

    fireEvent.click(denyBtn!);
    expect(onDecide.mock.calls[0]?.[0]).toBe("deny-once");
  });

  it("keeps advertised A/D shortcuts active when an action button has focus", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest({
        toolName: "bash",
        toolCategory: "shell",
        reviewerVerdict: { level: "low", reason: "test fixture — exercise A/D shortcut path, not R-4 HIGH NL gate" },
      })]} onDecide={onDecide} />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("bash");
    });

    const denyBtn = Array.from(document.body.querySelectorAll("button")).find(
      (button) => button.textContent === "거부",
    );
    expect(denyBtn).toBeTruthy();
    denyBtn!.focus();

    await waitForApprovalArming();
    // The advertised A shortcut is the narrow, non-durable decision.
    fireEvent.keyDown(denyBtn!, { key: "a", code: "KeyA" });
    expect(onDecide).toHaveBeenCalledWith("allow-once", undefined);

    onDecide.mockClear();
    fireEvent.keyDown(denyBtn!, { key: "d", code: "KeyD" });
    expect(onDecide).toHaveBeenCalledWith("deny-once", undefined);
  });

  it("moves across the three decision buttons with Left and Right arrows", async () => {
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />,
    );
    await waitFor(() => expect(document.body.textContent).toContain("read_file"));

    const deny = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.denyButton))!;
    const always = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))!;
    const once = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton))!;

    once.focus();
    fireEvent.keyDown(once, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(always);
    fireEvent.keyDown(always, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(deny);
    fireEvent.keyDown(deny, { key: "ArrowRight" });
    expect(document.activeElement).toBe(always);
    fireEvent.keyDown(always, { key: "ArrowRight" });
    expect(document.activeElement).toBe(once);
  });

  it("skips a disabled Always allow decision during arrow navigation", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          reviewerVerdict: { level: "high", reason: "shell command" },
          allowedChoices: ["allow-once", "deny-once"],
        })]}
        onDecide={vi.fn()}
      />,
    );

    const deny = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.denyButton))!;
    const always = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))!;
    const once = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton))!;
    expect(always).toBeDisabled();

    once.focus();
    fireEvent.keyDown(once, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(deny);
    fireEvent.keyDown(deny, { key: "ArrowRight" });
    expect(document.activeElement).toBe(once);
  });

  it("keeps route controls interactive and scopes decision shortcuts to the dock", async () => {
    const onDecide = vi.fn();
    const { container } = render(
      <main data-testid="background-route">
        <button type="button" data-testid="background-action">Background action</button>
        <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />
      </main>,
    );

    const background = container.querySelector<HTMLButtonElement>('[data-testid="background-action"]')!;
    const dock = container.querySelector<HTMLElement>(testIdSelector(TEST_IDS.approvalDock))!;
    const panel = container.querySelector<HTMLElement>('[data-testid="tool-approval-panel"]')!;
    expect(dock).toBeTruthy();
    expect(container.querySelector('[data-testid="background-route"]')?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector('[data-testid="background-route"]')?.getAttribute("aria-hidden")).toBeNull();
    expect(document.body.getAttribute("data-scroll-locked")).toBeNull();

    background.focus();
    fireEvent.keyDown(background, { key: "a", code: "KeyA" });
    fireEvent.keyDown(background, { key: "d", code: "KeyD" });
    fireEvent.keyDown(background, { key: "Escape", code: "Escape" });
    expect(onDecide).not.toHaveBeenCalled();

    panel.focus();
    await waitForApprovalArming();
    fireEvent.keyDown(panel, { key: "d", code: "KeyD" });
    expect(onDecide).toHaveBeenCalledWith("deny-once", undefined);
  });

  it("renders HIGH approval without any typeable approval control", async () => {
    const onDecide = vi.fn();
    const { container } = render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          requireExplicit: true,
          reviewerVerdict: { level: "high", reason: "destructive command" },
        })]}
        onDecide={onDecide}
      />,
    );

    expect(container.querySelector('input, textarea, [contenteditable="true"], [role="textbox"]'))
      .toBeNull();
    expect(container.querySelector('[data-testid="high-risk-audit-reason"]'))
      .toHaveTextContent("destructive command");
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("focuses the card on first mount and FIFO advance, then restores route focus", async () => {
    const onDecide = vi.fn();
    const first = makeRequest({ id: "req-focus-1" });
    const second = makeRequest({ id: "req-focus-2", toolName: "write_file" });
    const { container, rerender } = render(
      <main data-approval-scope>
        <button type="button" data-testid="return-target">Return target</button>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={onDecide} />
      </main>,
    );
    const returnTarget = container.querySelector<HTMLButtonElement>('[data-testid="return-target"]')!;
    returnTarget.focus();

    rerender(
      <main data-approval-scope>
        <button type="button" data-testid="return-target">Return target</button>
        <ApprovalDock conversationLabel="conversation" queue={[first, second]} onDecide={onDecide} />
      </main>,
    );
    await waitFor(() => {
      expect(document.activeElement).toBe(
        container.querySelector('[data-testid="tool-approval-panel"]'),
      );
    });

    container.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.denyButton))!.focus();
    rerender(
      <main data-approval-scope>
        <button type="button" data-testid="return-target">Return target</button>
        <ApprovalDock conversationLabel="conversation" queue={[second]} onDecide={onDecide} />
      </main>,
    );
    await waitFor(() => {
      expect(document.activeElement).toBe(container.querySelector('[data-testid="tool-approval-panel"]'));
    });
    const secondDecision = container.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.denyButton))!;
    secondDecision.focus();
    fireEvent.keyDown(secondDecision, { key: "d", code: "KeyD" });
    expect(onDecide).not.toHaveBeenCalled();
    await waitForApprovalArming();
    fireEvent.keyDown(secondDecision, { key: "d", code: "KeyD" });
    expect(onDecide).toHaveBeenCalledWith("deny-once", undefined);

    rerender(
      <main data-approval-scope>
        <button type="button" data-testid="return-target">Return target</button>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={onDecide} />
      </main>,
    );
    await waitFor(() => expect(document.activeElement).toBe(returnTarget));
  });

  it("does not take focus back from what took it while the card closed", async () => {
    const onDecide = vi.fn();
    const request = makeRequest({ id: "req-focus-elsewhere" });
    const tree = (queue: ApprovalRequest[]) => (
      <main data-approval-scope>
        <button type="button" data-testid="return-target">Return target</button>
        <button type="button" data-testid="browser-guest">Browser tab</button>
        <ApprovalDock conversationLabel="conversation" queue={queue} onDecide={onDecide} />
      </main>
    );
    const { container, rerender } = render(tree([]));
    const returnTarget = container.querySelector<HTMLButtonElement>('[data-testid="return-target"]')!;
    const guest = container.querySelector<HTMLButtonElement>('[data-testid="browser-guest"]')!;
    returnTarget.focus();
    rerender(tree([request]));
    await waitFor(() => expect(document.activeElement).toBe(container.querySelector('[data-testid="tool-approval-panel"]')));

    // The card closes; before its focus handoff runs, the agent clicks into a browser tab (the page's <webview> takes focus in the host document).
    rerender(tree([]));
    guest.focus();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(guest);
  });

  it("obscures only the covered composer and restores it with focus after approval", async () => {
    const request = makeRequest({ id: "req-covered-composer" });
    const { container, rerender } = render(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <button type="button" data-testid="background-action">Background action</button>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />
      </main>,
    );
    const composer = container.querySelector<HTMLElement>('[data-composer-placement]')!;
    const textarea = container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea))!;
    const background = container.querySelector<HTMLElement>('[data-testid="background-action"]')!;
    textarea.focus();

    rerender(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <button type="button" data-testid="background-action">Background action</button>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[request]} onDecide={vi.fn()} />
      </main>,
    );
    await waitFor(() => expect(composer).toHaveAttribute("inert"));
    expect(composer).toHaveAttribute("aria-hidden", "true");
    expect(composer).not.toBeVisible();
    expect(container.querySelector(testIdSelector(TEST_IDS.approvalDock))).toHaveFocus();
    expect(background).not.toHaveAttribute("inert");
    expect(background).not.toHaveAttribute("aria-hidden");

    rerender(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <button type="button" data-testid="background-action">Background action</button>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />
      </main>,
    );
    await waitFor(() => {
      expect(composer).not.toHaveAttribute("inert");
      expect(composer).not.toHaveAttribute("aria-hidden");
      expect(document.activeElement).toBe(textarea);
    });
  });

  describe("with a laid-out pane", () => {
    // jsdom lays nothing out: the pane and its composer report the rects a real pane would.
    const paneHeight = 800;
    let composerHeight = 150;
    let rects: { mockRestore: () => void } | undefined;
    beforeEach(() => {
      rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.dataset.testid === "pane") return new DOMRect(0, 0, 900, paneHeight);
        if (this.hasAttribute("data-composer-placement")) return new DOMRect(0, paneHeight - composerHeight, 900, composerHeight);
        return new DOMRect(0, 0, 0, 0);
      });
    });
    afterEach(() => {
      composerHeight = 150;
      rects?.mockRestore();
    });
    const pane = (queue: ApprovalRequest[], side = false) => (
      <main data-testid="pane" data-approval-scope>
        <div {...(side ? { "data-testid": "side-chat-composer-dock" } : {})} data-composer-placement={side ? undefined : "bottom"}>
          <textarea aria-label="Draft" />
        </div>
        <ApprovalDock conversationLabel="conversation" queue={queue} onDecide={vi.fn()} />
      </main>
    );

    it.each([150, 600])("stands over a composer %ipx tall and grows to its height", (height) => {
      composerHeight = height;
      const { getByTestId } = render(pane([makeRequest()]));
      const dock = getByTestId(TEST_IDS.approvalDock);
      expect(dock.style.bottom).toBe("max(0.75rem, env(safe-area-inset-bottom, 0px))");
      // The card's bottom gap is 12px, so this height reaches the composer's top; the pane still bounds it.
      expect(dock.style.minHeight).toContain(`min(${height - 12}px, calc(100% - `);
    });

    it.each([{ surface: "main", side: false }, { surface: "side", side: true }])("disables the $surface composer until the last queued card is answered", async ({ side }) => {
      const first = makeRequest({ id: "req-1" });
      const second = makeRequest({ id: "req-2" });
      const { getByLabelText, rerender } = render(pane([first, second], side));
      const composer = getByLabelText("Draft").parentElement as HTMLElement;
      for (const queue of [[first, second], [second]]) {
        rerender(pane(queue, side));
        await waitFor(() => expect(composer).toHaveAttribute("inert"));
        expect(composer).toHaveAttribute("aria-hidden", "true");
        expect(composer).not.toBeVisible();
      }
      rerender(pane([], side));
      await waitFor(() => expect(composer).not.toHaveAttribute("inert"));
      expect(composer).not.toHaveAttribute("aria-hidden");
      expect(composer).toBeVisible();
    });

    it("keeps the composer disabled while another dock in the scope still waits, and frees it after the last", async () => {
      const tree = (board: boolean, chat: boolean) => (
        <main data-testid="pane" data-approval-scope>
          <div data-composer-placement="bottom"><textarea aria-label="Draft" /></div>
          <ApprovalDock conversationLabel="board" queue={board ? [makeRequest({ id: "req-board" })] : []} onDecide={vi.fn()} />
          <ApprovalDock conversationLabel="conversation" queue={chat ? [makeRequest({ id: "req-chat" })] : []} onDecide={vi.fn()} />
        </main>
      );
      const { container, rerender } = render(tree(true, true));
      const composer = container.querySelector("[data-composer-placement]") as HTMLElement;
      await waitFor(() => expect(composer).toHaveAttribute("inert"));
      rerender(tree(false, true));
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
      expect(composer).toHaveAttribute("inert");
      rerender(tree(false, false));
      await waitFor(() => expect(composer).not.toHaveAttribute("inert"));
    });

    it("keeps keyboard focus on the card when a question arrives behind it, then hands it to the question", async () => {
      const { api } = makeMockAveApi();
      const question = { id: "q-1", sessionId: "s-1", questions: [{ question: "Which day?", choices: ["Today", "Tomorrow"] }], createdAt: 1 };
      const tree = (queue: ApprovalRequest[], questions: typeof question[]) => (
        <main data-testid="pane" data-approval-scope>
          <div data-composer-placement="bottom">
            <textarea aria-label="Draft" />
            <QuestionOverlay api={api as never} requests={questions} onResolved={vi.fn()} />
          </div>
          <ApprovalDock conversationLabel="conversation" queue={queue} onDecide={vi.fn()} />
        </main>
      );
      const { getByTestId, rerender, getByRole } = render(tree([makeRequest()], []));
      const dock = getByTestId(TEST_IDS.approvalDock);
      await waitFor(() => expect(dock.contains(document.activeElement)).toBe(true));
      rerender(tree([makeRequest()], [question]));
      // Let the question card's own focus frame run.
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
      expect(dock.contains(document.activeElement)).toBe(true);
      rerender(tree([], [question]));
      await waitFor(() => expect(document.activeElement).toBe(getByRole("option", { name: /Today/ })));
    });

    it("hands focus to a second dock still pending in the scope, not to the question behind it", async () => {
      const { api } = makeMockAveApi();
      const question = { id: "q-1", sessionId: "s-1", questions: [{ question: "Which day?", choices: ["Today", "Tomorrow"] }], createdAt: 1 };
      const tree = (chat: ApprovalRequest[]) => (
        <main data-testid="pane" data-approval-scope>
          <div data-composer-placement="bottom">
            <textarea aria-label="Draft" />
            <QuestionOverlay api={api as never} requests={[question]} onResolved={vi.fn()} />
          </div>
          <ApprovalDock conversationLabel="board" queue={[makeRequest({ id: "req-board" })]} onDecide={vi.fn()} />
          <ApprovalDock conversationLabel="conversation" queue={chat} onDecide={vi.fn()} />
        </main>
      );
      const { getAllByTestId, rerender } = render(tree([makeRequest({ id: "req-chat" })]));
      const chatDock = getAllByTestId(TEST_IDS.approvalDock).find((dock) => dock.dataset.approvalRequestId === "req-chat") as HTMLElement;
      await waitFor(() => expect(chatDock.contains(document.activeElement)).toBe(true));
      rerender(tree([]));
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
      const boardDock = getAllByTestId(TEST_IDS.approvalDock)[0] as HTMLElement;
      expect(boardDock.dataset.approvalRequestId).toBe("req-board");
      expect(boardDock.contains(document.activeElement)).toBe(true);
    });

    it("makes a dock that a later dock paints over inert until it is revealed, so only the visible card takes decisions", async () => {
      const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        return this.dataset.testid === TEST_IDS.approvalDock ? new DOMRect(12, 300, 600, 200) : new DOMRect(0, 0, 0, 0);
      });
      try {
        const decideBoard = vi.fn();
        // One element across renders: the board card does not re-render when the conversation card closes, so only its own
        // remeasure reveals it, as in the app.
        const boardDock = <ApprovalDock conversationLabel="board" queue={[makeRequest({ id: "req-board" })]} onDecide={decideBoard} />;
        const tree = (chat: ApprovalRequest[]) => (
          <main data-testid="pane" data-approval-scope>
            {boardDock}
            <ApprovalDock conversationLabel="conversation" queue={chat} onDecide={vi.fn()} />
          </main>
        );
        const { getAllByTestId, rerender } = render(tree([makeRequest({ id: "req-chat" })]));
        const dockFor = (id: string) => getAllByTestId(TEST_IDS.approvalDock).find((dock) => dock.dataset.approvalRequestId === id) as HTMLElement;
        const board = dockFor("req-board");
        const chat = dockFor("req-chat");
        await waitFor(() => expect(board).toHaveAttribute("inert"));
        expect(board).toHaveAttribute("aria-hidden", "true");
        expect(chat).not.toHaveAttribute("inert");
        expect(getOnboardingBlockerCount()).toBe(2);
        // Focus sits in the visible card; the covered card's buttons are out of the tab order and do not decide.
        await waitFor(() => expect(chat.contains(document.activeElement)).toBe(true));
        // jsdom's Tab ignores `inert`; a browser skips every control under it, so each of the covered card's buttons must sit there.
        const boardButtons = [...board.querySelectorAll("button")];
        expect(boardButtons.length).toBeGreaterThan(0);
        for (const button of boardButtons) expect(button.closest("[inert]")).toBe(board);
        // Even a button reached past the inert boundary (focus forced by script) takes no decision by Enter or click.
        const user = userEvent.setup();
        const boardApprove = board.querySelector(testIdSelector(TEST_IDS.approveButton)) as HTMLElement;
        boardApprove.focus();
        await user.keyboard("{Enter}");
        fireEvent.click(boardApprove);
        expect(decideBoard).not.toHaveBeenCalled();

        // Deciding the visible card's last request reveals the board card, which takes the keyboard once it is interactive.
        (chat.querySelector(testIdSelector(TEST_IDS.approveButton)) as HTMLElement).focus();
        // From here focus behaves as in a browser: nothing under `inert` can take it.
        const focus = HTMLElement.prototype.focus;
        const inertFocus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
          if (this.closest("[inert]") === null) focus.call(this, options);
        });
        onTestFinished(() => inertFocus.mockRestore());
        rerender(tree([]));
        await waitFor(() => expect(dockFor("req-board")).not.toHaveAttribute("inert"));
        expect(dockFor("req-board")).not.toHaveAttribute("aria-hidden");
        await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
        expect(dockFor("req-board").contains(document.activeElement)).toBe(true);
      } finally {
        rects.mockRestore();
      }
    });

    it("leaves the caret alone when the user moved into another field of the pane before the handoff frame", async () => {
      const tree = (chat: ApprovalRequest[]) => (
        <main data-testid="pane" data-approval-scope>
          <textarea aria-label="Draft" />
          <ApprovalDock conversationLabel="board" queue={[makeRequest({ id: "req-board" })]} onDecide={vi.fn()} />
          <ApprovalDock conversationLabel="conversation" queue={chat} onDecide={vi.fn()} />
        </main>
      );
      const { getAllByTestId, getByLabelText, rerender } = render(tree([makeRequest({ id: "req-chat" })]));
      const chatDock = getAllByTestId(TEST_IDS.approvalDock).find((dock) => dock.dataset.approvalRequestId === "req-chat") as HTMLElement;
      await waitFor(() => expect(chatDock.contains(document.activeElement)).toBe(true));
      rerender(tree([]));
      const draft = getByLabelText("Draft");
      draft.focus();
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
      expect(document.activeElement).toBe(draft);
    });

    describe("leaves focus the user moved before the handoff frame", () => {
      // The board card is one element across renders, so it stays covered until its own remeasure reveals it, as in the app.
      const setup = ({ board }: { board: boolean }) => {
        const { api } = makeMockAveApi();
        const question = { id: "q-1", sessionId: "s-1", questions: [{ question: "Which day?", choices: ["Today", "Tomorrow"] }], createdAt: 1 };
        const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
          return this.dataset.testid === TEST_IDS.approvalDock ? new DOMRect(12, 300, 600, 200) : new DOMRect(0, 0, 0, 0);
        });
        onTestFinished(() => rects.mockRestore());
        const boardDock = <ApprovalDock conversationLabel="board" queue={[makeRequest({ id: "req-board" })]} onDecide={vi.fn()} />;
        const tree = (chat: ApprovalRequest[]) => (
          <div>
            <main data-testid="pane" data-approval-scope>
              <button type="button">Board toolbar</button>
              <QuestionOverlay api={api as never} requests={[question]} onResolved={vi.fn()} />
              {board ? boardDock : null}
              <ApprovalDock conversationLabel="conversation" queue={chat} onDecide={vi.fn()} />
            </main>
            <section data-approval-scope>
              <textarea aria-label="Other tile draft" />
            </section>
          </div>
        );
        const view = render(tree([makeRequest({ id: "req-chat" })]));
        const chatDock = () => view.getAllByTestId(TEST_IDS.approvalDock).find((dock) => dock.dataset.approvalRequestId === "req-chat") as HTMLElement;
        const frames = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))); });
        return { ...view, tree, chatDock, frames };
      };

      it("a toolbar button in the pane", async () => {
        const { getByRole, rerender, tree, chatDock, frames } = setup({ board: true });
        await waitFor(() => expect(chatDock().contains(document.activeElement)).toBe(true));
        const toolbar = getByRole("button", { name: "Board toolbar" });
        rerender(tree([]));
        toolbar.focus();
        await frames();
        expect(document.activeElement).toBe(toolbar);
      });

      it("another tile's draft, while a question waits in the pane", async () => {
        const { getByLabelText, rerender, tree, chatDock, frames } = setup({ board: false });
        await waitFor(() => expect(chatDock().contains(document.activeElement)).toBe(true));
        const otherDraft = getByLabelText("Other tile draft");
        rerender(tree([]));
        otherDraft.focus();
        await frames();
        expect(document.activeElement).toBe(otherDraft);
      });
    });
  });

  it("keeps the card clear of the floating lane card: beside it in a wide pane, below it in a narrow one", () => {
    let paneWidth = 1400;
    const laneCardWidth = 368;
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "pane") return new DOMRect(0, 0, paneWidth, 800);
      if (this.dataset.testid === "lane-card") return new DOMRect(Math.max(16, paneWidth - 16 - laneCardWidth), 8, Math.min(laneCardWidth, paneWidth - 32), 300);
      if (this.dataset.testid === TEST_IDS.approvalDock) return new DOMRect(0, 500, paneWidth, 280);
      return new DOMRect(0, 0, 0, 0);
    });
    const pane = () => (
      <main data-testid="pane" data-approval-scope>
        <div data-testid="floating-right-lane"><section data-testid="lane-card">extension start</section></div>
        <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />
      </main>
    );
    try {
      const wide = render(pane());
      const laneLeft = paneWidth - 16 - laneCardWidth;
      // The card's right edge ends a gap short of the lane card's left edge; the lane keeps its full height.
      expect(wide.getByTestId(TEST_IDS.approvalDock).style.right).toBe(`${paneWidth - laneLeft + 8}px`);
      expect(wide.getByTestId(TEST_IDS.approvalDock).style.left).toBe("12px");
      expect(wide.getByTestId("pane").style.getPropertyValue("--approval-dock-lane-reserve")).toBe("");
      wide.unmount();

      paneWidth = 420;
      const narrow = render(pane());
      // No room beside the lane: the lane ends a gap above the card's top edge instead.
      expect(narrow.getByTestId(TEST_IDS.approvalDock).style.right).toBe("max(0.75rem, env(safe-area-inset-right, 0px))");
      expect(narrow.getByTestId("pane").style.getPropertyValue("--approval-dock-lane-reserve")).toBe(`${800 - 500 + 8}px`);
      narrow.unmount();
    } finally {
      rects.mockRestore();
    }
  });

  it("keeps a lane stacked above the card at its minimum height: the card shortens instead", () => {
    // A 400px narrow pane with a 240px composer: a card as tall as the composer would leave the lane too little height.
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "pane") return new DOMRect(0, 0, 420, 400);
      if (this.dataset.testid === "floating-right-lane") return new DOMRect(16, 8, 388, 376);
      if (this.dataset.testid === "lane-card") return new DOMRect(16, 8, 388, 300);
      if (this.hasAttribute("data-composer-placement")) return new DOMRect(0, 160, 420, 240);
      // Covering, capped at 400 - 12 - 176 = 212px.
      if (this.dataset.testid === TEST_IDS.approvalDock) return new DOMRect(12, 176, 396, 212);
      return new DOMRect(0, 0, 0, 0);
    });
    try {
      const { getByTestId } = render(
        <main data-testid="pane" data-approval-scope>
          <div data-testid="floating-right-lane"><section data-testid="lane-card">extension start</section></div>
          <div data-composer-placement="bottom"><textarea aria-label="Draft" /></div>
          <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />
        </main>,
      );
      const dock = getByTestId(TEST_IDS.approvalDock);
      // Lane room = lane top 8 + 10rem + gap 8 = 176px, and it bounds the height that hides the composer too.
      expect(dock.style.minHeight).toContain("- 176px");
      expect(dock.style.maxHeight).toContain("- 176px");
      // The lane ends above the card but keeps 10rem: its bottom inset is at most 400 - (8 + 160).
      expect(getByTestId("pane").style.getPropertyValue("--approval-dock-lane-reserve")).toBe("232px");
    } finally {
      rects.mockRestore();
    }
  });

  it("never lets the lane paint over a floor-height card in a short split pane, and both surfaces scroll their decisions into reach", () => {
    // A 242px pane body (280px split pane minus its header): 242 - 12 - 176 leaves the card under its 8rem floor.
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "pane") return new DOMRect(0, 0, 420, 242);
      if (this.dataset.testid === "floating-right-lane") return new DOMRect(16, 8, 388, 218);
      if (this.dataset.testid === "lane-card") return new DOMRect(16, 8, 388, 200);
      if (this.hasAttribute("data-composer-placement")) return new DOMRect(0, 142, 420, 100);
      // Covering at its 8rem floor: 242 - 12 - 128 = 102.
      if (this.dataset.testid === TEST_IDS.approvalDock) return new DOMRect(12, 102, 396, 128);
      return new DOMRect(0, 0, 0, 0);
    });
    try {
      const { getByTestId } = render(
        <main data-testid="pane" data-approval-scope>
          <div data-testid="floating-right-lane"><section data-testid="lane-card">extension start</section></div>
          <div data-composer-placement="bottom"><textarea aria-label="Draft" /></div>
          <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />
        </main>,
      );
      const dock = getByTestId(TEST_IDS.approvalDock);
      // The lane's bottom edge (242 - reserve) ends a gap above the card's top edge (102).
      const reserve = Number.parseFloat(getByTestId("pane").style.getPropertyValue("--approval-dock-lane-reserve"));
      expect(242 - reserve).toBeLessThanOrEqual(102 - 8);
      // The body shrinks first, down to a 5rem evidence viewport; past that the card (evidence and footer together) overflows
      // into the dock's scroll instead of being clipped or squeezing the command out of view.
      expect(dock.className).toContain("overflow-y-auto");
      expect(getByTestId("tool-approval-panel").className).not.toContain("overflow-hidden");
      const evidence = dock.querySelector('[data-testid="tool-approval-card"] > section') as HTMLElement;
      expect(evidence.classList.contains("min-h-20")).toBe(true);
      expect(evidence.classList.contains("min-h-0")).toBe(false);
      // A wheel past the evidence's end reaches the dock's scroll, which stops it short of the transcript.
      expect(evidence.classList.contains("overscroll-auto")).toBe(true);
      expect(evidence.classList.contains("overscroll-contain")).toBe(false);
      expect(dock.classList.contains("overscroll-contain")).toBe(true);
    } finally {
      rects.mockRestore();
    }
  });

  it("keeps the lane above the taller of two docks sharing a pane, and each dock withdraws only its own reserve", () => {
    const tops: Record<string, number> = { "req-board": 300, "req-chat": 500 };
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "pane") return new DOMRect(0, 0, 420, 800);
      if (this.dataset.testid === "lane-card") return new DOMRect(16, 8, 388, 200);
      const id = this.dataset.approvalRequestId;
      if (id !== undefined && tops[id] !== undefined) return new DOMRect(0, tops[id], 420, 800 - tops[id]);
      return new DOMRect(0, 0, 0, 0);
    });
    const tree = (board: boolean) => (
      <main data-testid="pane" data-approval-scope>
        <div data-testid="floating-right-lane"><section data-testid="lane-card">extension start</section></div>
        {board ? <ApprovalDock conversationLabel="board" queue={[makeRequest({ id: "req-board" })]} onDecide={vi.fn()} /> : null}
        <ApprovalDock conversationLabel="conversation" queue={[makeRequest({ id: "req-chat" })]} onDecide={vi.fn()} />
      </main>
    );
    try {
      const { getByTestId, rerender } = render(tree(true));
      const reserve = () => getByTestId("pane").style.getPropertyValue("--approval-dock-lane-reserve");
      // The board dock starts higher, so its reserve wins although the conversation dock measured last.
      expect(reserve()).toBe(`${800 - 300 + 8}px`);
      rerender(tree(false));
      expect(reserve()).toBe(`${800 - 500 + 8}px`);
    } finally {
      rects.mockRestore();
    }
  });

  it("blockingSurfaceCovers: a card in the composer's own surface covers it, one in another surface does not, a modal always does", () => {
    render(
      <main data-testid={TEST_IDS.routeCanvas}>
        <section data-approval-scope>
          <div data-composer-placement="bottom"><textarea data-testid="composer-a" /></div>
          <section data-testid="approval-dock" />
        </section>
        <section data-approval-scope>
          <div data-composer-placement="bottom"><textarea data-testid="composer-b" /></div>
        </section>
      </main>,
    );
    const composerA = document.querySelector('[data-testid="composer-a"]');
    const composerB = document.querySelector('[data-testid="composer-b"]');
    expect(blockingSurfaceCovers(composerA)).toBe(true);
    expect(blockingSurfaceCovers(composerB)).toBe(false);
    expect(blockingSurfaceCovers(null)).toBe(true); // no surface of its own: the window is its surface

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("data-state", "open");
    document.body.append(modal);
    try {
      expect(blockingSurfaceCovers(composerB)).toBe(true);
    } finally {
      modal.remove();
    }
  });

  it("inerts only the composer inside its own scope; a dock whose scope holds no composer inerts none", async () => {
    // Two tiles under one route canvas, each its own scope, plus a pane routed off its conversation; a scope with
    // no composer in it: the tile-2 card covers tile 2's composer only, and the routed pane's card covers neither.
    const { container } = render(
      <main data-testid={TEST_IDS.routeCanvas}>
        <section data-approval-scope data-testid="tile-1">
          <div data-composer-placement="bottom"><textarea data-testid="composer-1" /></div>
        </section>
        <section data-approval-scope data-testid="tile-2">
          <div data-composer-placement="bottom"><textarea data-testid="composer-2" /></div>
          <ApprovalDock conversationLabel="tile 2" queue={[makeRequest({ id: "req-tile-2" })]} onDecide={vi.fn()} />
        </section>
        <div data-approval-scope data-testid="routed-pane">
          <ApprovalDock conversationLabel="routed" queue={[makeRequest({ id: "req-routed" })]} onDecide={vi.fn()} />
        </div>
      </main>,
    );
    const [first, second] = Array.from(container.querySelectorAll<HTMLElement>("[data-composer-placement]"));
    expect(container.querySelectorAll(testIdSelector(TEST_IDS.approvalDock))).toHaveLength(2);
    await waitFor(() => expect(second).toHaveAttribute("inert"));
    expect(first).not.toHaveAttribute("inert");
    expect(first).not.toHaveAttribute("aria-hidden");
    // The routed pane's card alone: with no tile card up, still no composer is touched.
    const { container: alone } = render(
      <main data-testid={TEST_IDS.routeCanvas}>
        <section data-approval-scope>
          <div data-composer-placement="bottom"><textarea /></div>
        </section>
        <section data-approval-scope>
          <div data-composer-placement="bottom"><textarea /></div>
        </section>
        <div data-approval-scope data-testid="routed-pane">
          <ApprovalDock conversationLabel="routed" queue={[makeRequest({ id: "req-routed-alone" })]} onDecide={vi.fn()} />
        </div>
      </main>,
    );
    await waitFor(() => expect(alone.querySelector(testIdSelector(TEST_IDS.approvalDock))).not.toBeNull());
    for (const composer of alone.querySelectorAll("[data-composer-placement]")) {
      expect(composer).not.toHaveAttribute("inert");
      expect(composer).not.toHaveAttribute("aria-hidden");
    }
  });

  it("hands focus to a question that arrived beneath the approval overlay", async () => {
    const request = makeRequest({ id: "req-question-focus-handoff" });
    const { container, rerender } = render(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />
      </main>,
    );
    const textarea = container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea))!;
    textarea.focus();

    rerender(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
          <div data-testid={TEST_IDS.questionOverlay}>
            <button type="button" role="option" tabIndex={0} data-testid="question-choice">
              Today
            </button>
          </div>
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[request]} onDecide={vi.fn()} />
      </main>,
    );
    container.querySelector<HTMLElement>('[data-testid="tool-approval-panel"]')?.focus();
    await waitFor(() => {
      expect(document.activeElement).toBe(container.querySelector('[data-testid="tool-approval-panel"]'));
    });

    rerender(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
          <div data-testid={TEST_IDS.questionOverlay}>
            <button type="button" role="option" tabIndex={0} data-testid="question-choice">
              Today
            </button>
          </div>
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />
      </main>,
    );
    // Real IPC resolution can cause a second empty-queue render before the browser's next frame; that rerender must not cancel the focus handoff.
    rerender(
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
          <div data-testid={TEST_IDS.questionOverlay}>
            <button type="button" role="option" tabIndex={0} data-testid="question-choice">
              Today
            </button>
          </div>
        </div>
        <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />
      </main>,
    );

    await waitFor(() => {
      expect(document.activeElement).toBe(container.querySelector('[data-testid="question-choice"]'));
      expect(document.activeElement).not.toBe(textarea);
    });
  });

  it("hands focus to the question's first answer, not the focusable card that wraps it", async () => {
    // The real AskUserQuestionCard is itself a tab stop (tabIndex=0) and sits before its answers in the
    // document, so a document-order match would land on the card container instead of the first choice.
    const request = makeRequest({ id: "req-question-card-container" });
    const tree = (queue: ApprovalRequest[]) => (
      <main data-testid={TEST_IDS.routeCanvas} data-approval-scope>
        <div data-composer-placement="bottom">
          <textarea data-testid={TEST_IDS.composerTextarea} />
          <div data-testid={TEST_IDS.questionOverlay}>
            <div role="group" tabIndex={0} data-testid="question-card">
              <button type="button" role="option" tabIndex={0} data-testid="question-choice">
                Today
              </button>
            </div>
          </div>
        </div>
        <ApprovalDock conversationLabel="conversation" queue={queue} onDecide={vi.fn()} />
      </main>
    );
    const { container, rerender } = render(tree([request]));
    await waitFor(() => {
      expect(document.activeElement).toBe(container.querySelector('[data-testid="tool-approval-panel"]'));
    });

    rerender(tree([]));
    await waitFor(() => {
      expect(document.activeElement).toBe(container.querySelector('[data-testid="question-choice"]'));
    });
  });

  it("does not show tool name when queue is empty", () => {
    render(
      <ApprovalDock conversationLabel="conversation" queue={[]} onDecide={vi.fn()} />,
    );
    expect(document.body.textContent).not.toContain("read_file");
  });

  it("shows first item when multiple items in queue", async () => {
    const queue = [
      makeRequest({ id: "req-1" }),
      makeRequest({ id: "req-2", toolName: "write_file", toolCategory: "write" }),
    ];
    render(
      <ApprovalDock conversationLabel="conversation" queue={queue} onDecide={vi.fn()} />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("read_file");
    });
    expect(document.body.querySelector(testIdSelector(TEST_IDS.approvalDockQueueDepth))?.textContent)
      .toContain("1 / 2");
    expect(document.body.textContent).toContain("대기 중 1개");
    expect(document.body.textContent).not.toContain("모두 허용");
  });

  it("renders the sandbox capability row with ⚠ when kind=none (#691 round-1 user request)", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          sandboxCapability: {
            kind: "none",
            confidence: "verified",
            platform: "darwin",
            reason: "no OS sandbox configured for the host process",
          },
        })]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      const row = document.body.querySelector('[data-testid="tool-approval-sandbox"]');
      expect(row).toBeTruthy();
      // Round-5 UX MAJOR; plain Korean copy; raw English `reason` field no longer leaks into UI. toolApprovalDialog.sandboxNone is the canonical weak-sandbox message.
      expect(row!.textContent).toContain("⚠");
      expect(row!.textContent).toContain("격리되지 않고 내 계정 권한으로");
    });
  });

  // "Runs directly with your account" is true only for a local host process with no isolation; an assumed capability or an
  // MCP server (which may run elsewhere) gets wording that claims no more than the card knows.
  it.each([
    ["an assumed capability", { source: "builtin" as const, sandboxCapability: { kind: "os-sandbox" as const, confidence: "assumed" as const, platform: "darwin" as const, reason: "x" } }, "격리 여부를 확인하지 못했습니다"],
    ["an MCP tool without isolation", { source: "mcp" as const, toolName: "mcp_remote_fetch", sandboxCapability: { kind: "none" as const, confidence: "verified" as const, platform: "darwin" as const, reason: "x" } }, "Ave가 이 작업을 따로 격리하지 않습니다"],
  ])("does not claim a direct account run for %s", async (_name, overrides, expected) => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({ toolName: "bash", toolCategory: "shell", ...overrides })]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      const row = document.body.querySelector('[data-testid="tool-approval-sandbox"]');
      expect(row?.textContent).toContain(expected);
      expect(row?.textContent).not.toContain("내 계정 권한");
    });
  });

  it("renders the sandbox capability row WITHOUT ⚠ when kind=os-sandbox + confidence=verified", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          sandboxCapability: {
            kind: "os-sandbox",
            confidence: "verified",
            platform: "linux",
            reason: "the sandbox runtime (bwrap) active — fs+process+network contained",
          },
        })]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      const row = document.body.querySelector('[data-testid="tool-approval-sandbox"]');
      expect(row).toBeTruthy();
      // Round-5 UX MAJOR; strong sandbox renders "OS 격리 활성".
      expect(row!.textContent).toContain("OS 격리 활성");
      expect(row!.textContent).not.toContain("os-sandbox");
      expect(row!.textContent).not.toContain("⚠");
    });
  });

  it("renders ⚠ weak when kind=partial (HIGH-1 SOT consumer regression guard)", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          sandboxCapability: {
            kind: "partial",
            confidence: "verified",
            platform: "darwin",
            reason: "partial OS isolation profile",
          },
        })]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      const row = document.body.querySelector('[data-testid="tool-approval-sandbox"]');
      expect(row).toBeTruthy();
      // MAJOR-2.1 fix: partial now shows its own distinct Korean label (partial isolation IS present; "OS 격리 없음" was factually wrong)
      expect(row!.textContent).toContain("⚠");
      expect(row!.textContent).toContain("OS 격리 부분적");
    });
  });

  it("renders ℹ fs-only label when kind=fs-only + confidence=verified", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          sandboxCapability: {
            kind: "fs-only",
            confidence: "verified",
            platform: "linux",
            reason: "landlock LSM active",
          },
        })]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      const row = document.body.querySelector('[data-testid="tool-approval-sandbox"]');
      expect(row).toBeTruthy();
      // MAJOR-2.1 fix: fs-only now shows Korean label instead of raw "OS 격리 활성 (fs-only)"
      expect(row!.textContent).not.toContain("⚠");
      expect(row!.textContent).toContain("파일시스템만 격리");
      expect(row!.textContent).not.toContain("landlock");
    });
  });

  it("omits the sandbox row entirely when sandboxCapability is undefined", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({ toolName: "read_file", toolCategory: "read" })]}
        onDecide={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="tool-approval-sandbox"]')).toBeNull();
    });
  });

  it("surfaces captured permission evaluation context instead of reconstructing sandbox details from args", async () => {
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "powershell",
          toolCategory: "shell",
          args: { command: "Get-ChildItem", cwd: "stale-from-args" },
          reviewerVerdict: { level: "medium", reason: "shell unclassified" },
          evaluationContext: makeEvaluationContext({
            executionCwd: "C:\\Users\\example\\workspace\\ave-project\\ave",
            allowedDirectories: ["C:\\Users\\example\\workspace\\ave-project\\ave"],
            targetFilePaths: [],
          }),
        })]}
        onDecide={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.body.textContent).toContain("실행 위치와 허용 범위");
      expect(document.body.textContent).toContain("C:\\Users\\example\\workspace\\ave-project\\ave");
    });
    // The card says these in words; the format and framework versions are constants of the build and are not on it.
    expect(document.body.textContent).not.toContain("permission-evaluation-context/v1");
    expect(document.body.textContent).not.toMatch(/policy=|headless=|framework=|pathFields=/);
  });

  it("carries Stop in its header while a turn runs, and not otherwise", () => {
    const onStop = vi.fn();
    const { rerender } = render(<ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} onStop={onStop} />);
    const stop = document.querySelector<HTMLElement>('[data-testid="approval-dock-stop"]');
    expect(stop?.textContent).toBe("중지");
    // In the header, before the decision: stopping does not depend on answering.
    expect(stop?.closest("header")).not.toBeNull();
    fireEvent.click(stop as HTMLElement);
    expect(onStop).toHaveBeenCalledOnce();
    rerender(<ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={vi.fn()} />);
    expect(document.querySelector('[data-testid="approval-dock-stop"]')).toBeNull();
  });

  it("renders out-of-allowed-dir in the same non-modal frame as every other kind", async () => {
    // One approval frame: a path grant shares the identity strip, review expander, and decision row
    // of every other request. Rendering a second surface here would put two formats on one decision.
    const onDecide = vi.fn();
    const onOpenPermanentDeny = vi.fn();
    const { container } = render(
      <ApprovalDock conversationLabel="conversation"
        queue={[
          makeRequest({
            kind: "out-of-allowed-dir",
            toolName: "read_file",
            reason: "out-of-allowed-dir",
            requireExplicit: true,
            outOfAllowedDir: {
              candidatePath: "/Users/example/Documents/project/notes.md",
              suggestedParent: "/Users/example/Documents/project",
              currentAllowed: ["/Users/example/workspace/GIT/github/ave-project"],
              adjacencyWarnings: [],
            },
          }),
        ]}
        onDecide={onDecide}
        onOpenPermanentDeny={onOpenPermanentDeny}
      />,
    );

    expect(container.querySelector(testIdSelector(TEST_IDS.approvalDock))).toBeTruthy();
    expect(container.querySelector('[data-testid="tool-approval-panel"]')).toBeTruthy();
    expect(container.querySelector(testIdSelector(TEST_IDS.denyButton))).toBeTruthy();
    expect(container.querySelector(testIdSelector(TEST_IDS.allowSessionButton))).toBeTruthy();
    expect(container.querySelector(testIdSelector(TEST_IDS.approveButton))).toBeTruthy();
    expect(container.querySelector(testIdSelector(TEST_IDS.approvalReviewDetails))).toBeTruthy();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain("/Users/example/Documents/project/notes.md");
    // Always deny is selected from the Deny dropdown; its Edit rule opens the exact deny in Settings.
    fireEvent.click(openDecisionMenu("deny-always"));
    fireEvent.click(container.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.openPermanentDenySettings))!);
    expect(onOpenPermanentDeny).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "out-of-allowed-dir", toolName: "read_file" }),
      "low",
    );
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("uses the host fallback verdict for a shell out-of-dir exact deny", async () => {
    const onOpenPermanentDeny = vi.fn();
    const { container } = render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          kind: "out-of-allowed-dir",
          toolName: "bash",
          toolCategory: "shell",
          reason: "out-of-allowed-dir",
          requireExplicit: true,
          outOfAllowedDir: {
            candidatePath: "/Users/example/Documents/project/output.txt",
            suggestedParent: "/Users/example/Documents/project",
            currentAllowed: ["/Users/example/workspace/GIT/github/ave-project"],
            adjacencyWarnings: [],
          },
        })]}
        onDecide={vi.fn()}
        onOpenPermanentDeny={onOpenPermanentDeny}
      />,
    );

    fireEvent.click(openDecisionMenu("deny-always"));
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.openPermanentDenySettings))!,
    );
    expect(onOpenPermanentDeny).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "bash", toolCategory: "shell" }),
      "high",
    );
  });

  it("shows a read-only HIGH reason from the originating request and enables explicit approval", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          reviewerVerdict: { level: "high", reason: "shell command" },
          trustOrigin: "llm-tool-arg",
          approvalPurpose: {
            text: "사용자 요청에 따라 프로젝트 빌드 결과를 확인합니다.",
            source: "conversation",
            confidence: "sufficient",
          },
        })]}
        onDecide={onDecide}
      />,
    );

    expect(document.body.querySelector('[data-testid="high-risk-audit-reason"]')).toHaveTextContent(
      "사용자 요청에 따라 프로젝트 빌드 결과를 확인합니다.",
    );
    expect(document.body.textContent).toContain("사용자 요청에서 가져온 사유");

    const approve = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton));
    expect(approve).toBeTruthy();
    expect(approve!.disabled).toBe(false);
    fireEvent.click(approve!);

    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-once", undefined));
    expect(window.ave.userApproval.record).not.toHaveBeenCalled();
  });

  it("uses the permission-audit reason for HIGH without asking the user to type", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "bash",
          toolCategory: "shell",
          reviewerVerdict: { level: "high", reason: "shell command" },
          approvalPurpose: {
            text: "입력만으로는 목적을 확정할 수 없습니다.",
            source: "tool-input",
            confidence: "insufficient",
          },
        })]}
        onDecide={onDecide}
      />,
    );

    expect(document.body.querySelector('[data-testid="high-risk-audit-reason"]')).toHaveTextContent(
      "shell command",
    );
    expect(document.body.textContent).toContain("권한 감사 요약");
    const approve = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton));
    expect(approve?.disabled).toBe(false);
    fireEvent.click(approve!);

    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-once", undefined));
    expect(window.ave.userApproval.record).not.toHaveBeenCalled();
  });

  it("does not treat tool input as a user-provided HIGH reason", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolName: "plugin_send",
          toolCategory: "network",
          reviewerVerdict: { level: "high", reason: "external send" },
          trustOrigin: "llm-tool-arg",
          approvalPurpose: {
            text: "사용자 요청에 따라 관리자에게 토큰을 전송합니다.",
            source: "tool-input",
            confidence: "sufficient",
          },
        })]}
        onDecide={onDecide}
      />,
    );

    expect(document.body.querySelector('[data-testid="high-risk-audit-reason"]')).toHaveTextContent(
      "external send",
    );
    expect(document.body.textContent).toContain("권한 감사 요약");
    expect(document.body.textContent).not.toContain("사용자 요청에서 가져온 사유");
    expect(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton))).toBeEnabled();
  });

  it("Always allow records the exact host-bound tuple with canonical JSON args", async () => {
    // Verifies that window.ave.userApproval.record is called with a payload containing all 5 required fields: toolName, args (canonical JSON string), source, trustOrigin,
    // approvalCacheKey. Catches future regression of any field. Fixture sets trustOrigin + approvalCacheKey explicitly so a regression that drops the spread won't pass via TypeScript-only optional shape.
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({ trustOrigin: "user-keyboard", approvalCacheKey: "test-key-r5" })]}
        onDecide={onDecide}
      />,
    );
    await waitFor(() => {
      expect(document.body.textContent).toContain("read_file");
    });
    const allowBtn = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton));
    expect(allowBtn).toBeTruthy();
    fireEvent.click(allowBtn!);
    await waitFor(() => expect(onDecide).toHaveBeenCalled());
    // Assert all 5 required fields in record payload; runtime regression guard.
    expect(window.ave.userApproval.record).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        toolName: expect.any(String),
        args: expect.any(String),
        source: expect.any(String),
        decision: "allow",
        scope: "persistent",
        trustOrigin: "user-keyboard",
        approvalCacheKey: "test-key-r5",
      }),
    );
    // args must be a canonical JSON object string (parseable, non-null object).
    const recordPayload = (window.ave.userApproval.record as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    const parsedArgs = JSON.parse(recordPayload.args as string) as unknown;
    expect(parsedArgs !== null && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)).toBe(true);
  });

  it("Allow once never writes exact decision memory", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />,
    );
    await waitFor(() => expect(document.body.textContent).toContain("read_file"));
    const approve = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton));
    fireEvent.click(approve!);
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-once", undefined));
    expect(window.ave.userApproval.record).not.toHaveBeenCalled();
  });

  it("shows compact write summary, collapsed review affordance, and exact-deny Settings link", async () => {
    const onOpenPermanentDeny = vi.fn();
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest({
          toolCategory: "write",
          reason: "user confirmation required (category: write, trust: medium)",
        })]}
        onDecide={onDecide}
        onOpenPermanentDeny={onOpenPermanentDeny}
      />,
    );
    await waitFor(() => expect(document.body.textContent).toContain("read_file"));
    const impact = document.body.querySelector<HTMLElement>('[data-testid="approval-impact-summary"]');
    expect(impact).toBeTruthy();
    expect(impact).not.toHaveTextContent("user confirmation required");
    expect(impact).not.toHaveTextContent("category: write");
    expect(document.body.textContent).toContain("쓰기");
    const details = document.body.querySelector<HTMLDetailsElement>(testIdSelector(TEST_IDS.approvalReviewDetails));
    expect(details).toBeTruthy();
    expect(details!.open).toBe(false);
    expect(document.body.textContent).toContain("대상·영향·보호 조치·전체 입력을 펼쳐서 확인");
    fireEvent.click(openDecisionMenu("deny-always"));
    fireEvent.click(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.openPermanentDenySettings))!);
    expect(onOpenPermanentDeny).toHaveBeenCalledWith(
      expect.objectContaining({ id: "req-1", toolName: "read_file" }),
      "medium",
    );
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("'이 프로젝트에서 항상 허용' records a persistent grant", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />,
    );
    await waitFor(() => expect(document.body.textContent).toContain("read_file"));
    fireEvent.click(openDecisionMenu("allow-project"));
    const alwaysBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent === "이 프로젝트에서 항상 허용",
    );
    expect(alwaysBtn).toBeTruthy();
    fireEvent.click(alwaysBtn!);
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-always", undefined));
    expect(window.ave.userApproval.record).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "allow", scope: "persistent" }),
    );
  });

  it("locks every decision path while an exact allow record is in flight", async () => {
    let resolveRecord!: (value: { ok: true }) => void;
    const record = window.ave.userApproval.record as ReturnType<typeof vi.fn>;
    record.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRecord = resolve;
    }));
    const onDecide = vi.fn();
    const onOpenPermanentDeny = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest()]}
        onDecide={onDecide}
        onOpenPermanentDeny={onOpenPermanentDeny}
      />,
    );

    fireEvent.click(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))!);
    await waitFor(() => {
      expect(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.denyButton))).toBeDisabled();
      expect(document.body.querySelector<HTMLButtonElement>('[data-testid="approval-deny-menu"]')).toBeDisabled();
      expect(document.body.querySelector<HTMLButtonElement>('[data-testid="approval-allow-menu"]')).toBeDisabled();
    });
    const panel = document.body.querySelector<HTMLElement>('[data-testid="tool-approval-panel"]')!;
    panel.focus();
    await waitForApprovalArming();
    fireEvent.keyDown(panel, { key: "d" });
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(onDecide).not.toHaveBeenCalled();
    expect(onOpenPermanentDeny).not.toHaveBeenCalled();

    await act(async () => resolveRecord({ ok: true }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onDecide).toHaveBeenCalledWith("allow-always", undefined);
  });

  it("locks decisions but keeps the Settings return path available while exact deny is edited", async () => {
    const onDecide = vi.fn();
    const onOpenPermanentDeny = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[makeRequest()]}
        onDecide={onDecide}
        onOpenPermanentDeny={onOpenPermanentDeny}
        interactionLocked
      />,
    );

    expect(document.body.querySelector('[data-testid="approval-decision-locked"]'))
      .toHaveTextContent("설정에서 이 정확한 거부를 저장하거나 취소");
    expect(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.denyButton))).toBeDisabled();
    expect(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))).toBeDisabled();
    expect(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.approveButton))).toBeDisabled();

    const panel = document.body.querySelector<HTMLElement>('[data-testid="tool-approval-panel"]')!;
    fireEvent.keyDown(panel, { key: "a" });
    fireEvent.keyDown(panel, { key: "d" });
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(onDecide).not.toHaveBeenCalled();

    fireEvent.click(
      document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.openPermanentDenySettings))!,
    );
    expect(onOpenPermanentDeny).toHaveBeenCalledWith(
      expect.objectContaining({ id: "req-1" }),
      "low",
    );
  });

  it("never applies an old async record completion to the next FIFO head", async () => {
    let resolveRecord!: (value: { ok: true }) => void;
    const record = window.ave.userApproval.record as ReturnType<typeof vi.fn>;
    record.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRecord = resolve;
    }));
    const onDecide = vi.fn();
    const first = makeRequest({ id: "req-old" });
    const next = makeRequest({ id: "req-next", toolName: "write_file", args: { path: "/tmp/next" } });
    const { rerender } = render(<ApprovalDock conversationLabel="conversation" queue={[first]} onDecide={onDecide} />);

    fireEvent.click(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))!);
    await waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    rerender(<ApprovalDock conversationLabel="conversation" queue={[next]} onDecide={onDecide} />);
    expect(document.body.querySelector(testIdSelector(TEST_IDS.approvalDock)))
      .toHaveAttribute("data-approval-request-id", "req-next");

    await act(async () => resolveRecord({ ok: true }));
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("starts every FIFO head with review details collapsed", async () => {
    const first = makeRequest({ id: "req-details-1" });
    const next = makeRequest({ id: "req-details-2", toolName: "write_file" });
    const { rerender } = render(<ApprovalDock conversationLabel="conversation" queue={[first]} onDecide={vi.fn()} />);
    const firstDetails = document.body.querySelector<HTMLDetailsElement>(testIdSelector(TEST_IDS.approvalReviewDetails))!;
    fireEvent.click(firstDetails.querySelector("summary")!);
    expect(firstDetails.open).toBe(true);

    rerender(<ApprovalDock conversationLabel="conversation" queue={[next]} onDecide={vi.fn()} />);
    expect(document.body.querySelector<HTMLDetailsElement>(testIdSelector(TEST_IDS.approvalReviewDetails))?.open)
      .toBe(false);
  });

  it("keeps the request open when the exact allow cannot be saved", async () => {
    const onDecide = vi.fn();
    const record = window.ave.userApproval.record as ReturnType<typeof vi.fn>;
    record.mockResolvedValueOnce({ ok: false, error: "managed", message: "disk unavailable" });
    render(<ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />);

    fireEvent.click(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))!);

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="exact-decision-save-error"]')?.textContent)
        .toContain("정확 일치 권한 결정을 저장하지 못했습니다.");
      expect(document.body.querySelector('[data-testid="exact-decision-save-error"]')?.textContent)
        .not.toContain("disk unavailable");
    });
    expect(onDecide).not.toHaveBeenCalled();
    expect(document.body.querySelector(testIdSelector(TEST_IDS.approvalDock))).toBeTruthy();
  });

  it("answers once with a notice when the host cannot save because boot refused the home folder", async () => {
    const onDecide = vi.fn();
    const notice = vi.fn();
    const record = window.ave.userApproval.record as ReturnType<typeof vi.fn>;
    record.mockResolvedValueOnce({ ok: false, error: HOME_FOLDER_REFUSED, message: "Fix the folder permissions first" });
    const surface = { notice } as unknown as ApprovalSurfaceContextValue;
    render(
      <ApprovalSurfaceProvider value={surface}>
        <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />
      </ApprovalSurfaceProvider>,
    );

    fireEvent.click(document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton))!);

    await waitFor(() => expect(onDecide).toHaveBeenCalledWith("allow-once", undefined));
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith("이번 한 번만 허용했습니다. 내 계정만 Ave 폴더를 바꿀 수 있는지 확인하지 못해 승인을 기억하지 않습니다. 설정 > 권한에서 폴더 권한을 수정한 뒤 Ave를 다시 시작하세요.");
    expect(document.body.querySelector('[data-testid="exact-decision-save-error"]')).toBeNull();
  });

  it("keeps Always allow visible but disabled for HIGH verdicts", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation"
        queue={[
          makeRequest({
            reviewerVerdict: { level: "high", reason: "destructive write" },
          }),
        ]}
        onDecide={onDecide}
      />,
    );
    await waitFor(() => expect(document.body.textContent).toContain("read_file"));
    const alwaysBtn = document.body.querySelector<HTMLButtonElement>(testIdSelector(TEST_IDS.allowSessionButton));
    expect(alwaysBtn).toBeTruthy();
    expect(alwaysBtn!.disabled).toBe(true);
    expect(alwaysBtn!.title).toContain("세션마다 다시 검토");
    expect(document.body.querySelector('[data-testid="allow-always-unavailable-reason"]'))
      .toHaveTextContent("세션마다 다시 검토");
    expect(onDecide).not.toHaveBeenCalled();
    expect(window.ave.userApproval.record).not.toHaveBeenCalled();
  });

  it("deny choices never write Store B (no record IPC)", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalDock conversationLabel="conversation" queue={[makeRequest()]} onDecide={onDecide} />,
    );
    await waitFor(() => expect(document.body.textContent).toContain("read_file"));
    const denyBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent === "거부",
    );
    expect(denyBtn).toBeTruthy();
    fireEvent.click(denyBtn!);
    expect(onDecide.mock.calls[0]?.[0]).toBe("deny-once");
    expect(window.ave.userApproval.record).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});


function UnheldNameProbe({ id, api, listed }: { id: string; api: Parameters<typeof useUnheldConversationName>[0]; listed?: { id: string; title: string } }) {
  return <output data-testid="name">{JSON.stringify(useUnheldConversationName(api, { sessionId: id }, listed, t, "ko"))}</output>;
}

describe("unattributed panel approval labels", () => {
  it("names only an unattributed plugin request as a panel", () => {
    const label = unattributedRequestLabel({ sourcePluginId: "sample-panel" }, t);
    expect(label).toBe("익스텐션 패널 요청 · sample-panel");
    const { getAllByText } = render(<ApprovalLaneCard conversationLabel={label} queue={[makeRequest()]} onDecide={vi.fn()} />);
    expect(getAllByText(label).length).toBeGreaterThan(0);
  });
  it("names session-bound plugin requests without the panel label", () => {
    expect(unattributedRequestLabel({ sourcePluginId: "sample-panel", sessionId: "background-chat" }, t))
      .toBe("익스텐션 요청 · sample-panel");
  });
  it("retains host and unopened conversation attribution", () => {
    expect(unattributedRequestLabel({}, t)).toBe("호스트 요청");
    expect(unattributedRequestLabel({ sessionId: "closed-chat" }, t)).toBe("어느 타일에도 열려 있지 않은 대화");
  });
  // The review details of a request from a conversation that no surface holds: its title in quotation marks; without a
  // title, when its scheduled run started; an id never stands for a name.
  it("names a conversation that no surface holds by its title, else by when it started, never by its id", () => {
    const id = "1a2b3c4d-0000-4000-8000-000000000000";
    const request = { sessionId: id };
    const at = (hour: number, minute: number, day = 2) => new Date(2027, 0, day, hour, minute).getTime();
    expect(unheldConversationName(request, { id, title: "분기 회의록 정리" }, t, "ko")).toEqual({ conversationTitle: "분기 회의록 정리" });
    // The host's stand-in title spells the id short.
    expect(unheldConversationName(request, { id, title: "세션 1a2b3c4d" }, t, "ko")).toEqual({});
    expect(unheldConversationName(request, { id, title: "세션 1a2b3c4d", routineFiredAt: new Date(at(7, 17)).toISOString() }, t, "ko", at(9, 0)))
      .toEqual({ conversationStarted: "07:17에 시작한 대화" });
    // Another day: the clock alone would not say when.
    const earlier = unheldConversationName(request, { id, title: "세션 1a2b3c4d", routineFiredAt: new Date(at(7, 17, 1)).toISOString() }, t, "ko", at(9, 0));
    expect(earlier.conversationStarted).toMatch(/2027.*7:17에 시작한 대화$/);
    // A conversation the window's list does not hold, and a request of no conversation: the card's label stands.
    expect(unheldConversationName(request, undefined, t, "ko")).toEqual({});
    expect(unheldConversationName({}, { id, title: "분기 회의록 정리" }, t, "ko")).toEqual({});
  });
  it("reads the name of a conversation the window does not list from the host, and names nothing when the host cannot", async () => {
    const id = "1a2b3c4d-0000-4000-8000-000000000000";
    const name = (view: ReturnType<typeof render>) => JSON.parse(view.getByTestId("name").textContent ?? "{}") as Record<string, string>;
    const history = vi.fn().mockResolvedValue({ ok: true, messages: [{ role: "user", content: "분기 회의록을 정리해 줘" }] });
    const read = render(<UnheldNameProbe id={id} api={{ chatSessionHistory: history }} />);
    expect(name(read)).toEqual({});
    await waitFor(() => expect(name(read)).toEqual({ conversationTitle: "분기 회의록을 정리해 줘" }));
    expect(history).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledWith(id);
    read.unmount();
    // No title to be had: the time of the first message says when the conversation started, unless earlier messages or a
    // summary stand before it.
    const firstAt = new Date(2026, 11, 30, 7, 17).getTime();
    const untitled = { ok: true, messages: [{ role: "assistant", content: "", createdAt: firstAt }] };
    const started = render(<UnheldNameProbe id={id} api={{ chatSessionHistory: vi.fn().mockResolvedValue(untitled) }} />);
    await waitFor(() => expect(name(started).conversationStarted).toMatch(/2026.*7:17에 시작한 대화$/));
    started.unmount();
    for (const later of [{ ...untitled, historyPage: { before: "cursor" } }, { ...untitled, preambleChars: 120 }]) {
      const asked = vi.fn().mockResolvedValue(later);
      const view = render(<UnheldNameProbe id={id} api={{ chatSessionHistory: asked }} />);
      await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
      await act(async () => { await Promise.resolve(); });
      expect(name(view)).toEqual({});
      view.unmount();
    }
    // A listed conversation is not asked about.
    const unasked = vi.fn();
    const listed = render(<UnheldNameProbe id={id} api={{ chatSessionHistory: unasked }} listed={{ id, title: "결제 모듈 검토" }} />);
    expect(name(listed)).toEqual({ conversationTitle: "결제 모듈 검토" });
    expect(unasked).not.toHaveBeenCalled();
    listed.unmount();
    // The host refuses or fails: the card's label stands.
    for (const failing of [vi.fn().mockResolvedValue({ ok: false, messages: [] }), vi.fn().mockRejectedValue(new Error("unreadable"))]) {
      const view = render(<UnheldNameProbe id={id} api={{ chatSessionHistory: failing }} />);
      await waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
      await act(async () => { await Promise.resolve(); });
      expect(name(view)).toEqual({});
      view.unmount();
    }
  });
  it("shows the title in quotation marks, or the start sentence as it is, in the review details of a lane card", () => {
    const named = render(<ApprovalLaneCard conversationLabel="어느 타일에도 열려 있지 않은 대화" conversationTitle="분기 회의록 정리"
      queue={[makeRequest({ sessionId: "closed-chat" })]} onDecide={vi.fn()} />);
    expect(named.getByTestId("approval-conversation-id")).toHaveTextContent("“분기 회의록 정리”");
    named.unmount();
    const started = render(<ApprovalLaneCard conversationLabel="어느 타일에도 열려 있지 않은 대화" conversationStarted="07:17에 시작한 대화"
      queue={[makeRequest({ sessionId: "closed-chat" })]} onDecide={vi.fn()} />);
    expect(started.getByTestId("approval-conversation-id").textContent).toBe("07:17에 시작한 대화");
  });
  it("names an extension-start consent as a start no turn waits on, though it carries the turn's session", () => {
    expect(unattributedRequestLabel({ kind: "extension-start", sessionId: "open-chat" }, t))
      .toBe("확장 기능 시작 · 대화 턴은 이 답을 기다리지 않습니다");
  });
});
