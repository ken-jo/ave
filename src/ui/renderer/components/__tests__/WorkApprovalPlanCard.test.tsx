import { setLocale, t } from "../../../../i18n/runtime.js";
import { loadLocaleMessages, messages } from "../../../../i18n/messages/index.js";

// @vitest-environment jsdom
/** 확인 필요 plan approvals: the stored plan as a real card (the agent's plan beside the host's facts), decided only by a button press that
 * sends the run id and stored hash; queued plans expand before they can be decided; a re-planning plan is listed but not counted; and the
 * all-projects mode groups every authorized project. */
import "../../../../../test/renderer/setup.js";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { getOnboardingBlockerCount } from "../../../../components/ui/modal-presence.js";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { WorkApprovalStack, type WorkApprovalActions } from "../work-approvals/WorkApprovalStack.js";
import { splitPlanSections } from "../work-approvals/PlanDecisionControls.js";
import type { AveApi } from "../../types.js";
import type {
  WorkApprovalListResult,
  WorkApprovalProject,
  WorkApprovalView,
  WorkPlanApprovalView,
  WorkProposalApprovalView,
} from "../../../../shared/work-approvals-types.js";

const CHECKOUT = { projectRoot: "/work/checkout", projectName: "checkout" };
const PROJECTS: WorkApprovalProject[] = [
  { projectRoot: "/work/default", projectName: "기본 프로젝트", isDefault: true },
  { projectRoot: "/work/checkout", projectName: "checkout", isDefault: false },
  { projectRoot: "/work/handbook", projectName: "team-handbook", isDefault: false },
];
const HASH = "a".repeat(64);
const NOW = Date.parse("2026-06-15T12:12:00.000Z");

const STRUCTURED_PLAN = [
  "## Summary",
  "Retry failed payment webhooks.",
  "## Steps",
  "1. Read the webhook handler.",
  "2. Add a retry queue.",
  "## Changes",
  "src/webhooks/*",
  "## Risks",
  "Duplicate deliveries; revert the queue commit.",
].join("\n");

function plan(overrides: Partial<WorkPlanApprovalView> = {}): WorkPlanApprovalView {
  return {
    kind: "plan",
    key: "plan:4",
    scope: { type: "project", projectRoot: CHECKOUT.projectRoot, isDefault: false },
    title: "Retry payment webhooks",
    arrivedAt: "2026-06-15T12:00:00.000Z",
    itemId: 4,
    runId: "run-4",
    planHash: HASH,
    plan: STRUCTURED_PLAN,
    revision: 0,
    planNumber: 1,
    phase: "pending",
    stale: false,
    ...overrides,
  };
}

function proposal(overrides: Partial<WorkProposalApprovalView> = {}): WorkProposalApprovalView {
  return {
    kind: "proposal",
    key: "proposal:indexer:k:1",
    scope: { type: "unscoped" },
    title: "Re-index the reports folder",
    arrivedAt: "2026-06-15T12:05:00.000Z",
    proposalId: "indexer:k:1",
    summary: "18 files changed.",
    pluginLabel: "Indexer",
    priority: "medium",
    expiresAt: "2026-06-22T12:00:00.000Z",
    state: "Stale.",
    evidence: [],
    blockers: [],
    ...overrides,
  };
}

function okList(items: WorkApprovalView[], total = items.filter((i) => i.kind !== "plan" || i.phase === "pending").length): WorkApprovalListResult {
  return { ok: true, items, total, projects: PROJECTS };
}

function stubApi(result: WorkApprovalListResult | ((request: unknown) => WorkApprovalListResult | Promise<WorkApprovalListResult>), decide?: AveApi["decideWorkPlan"]) {
  let changed: (() => void) | null = null;
  const list = vi.fn(async (request: unknown) => (typeof result === "function" ? result(request) : result));
  const decideWorkPlan = vi.fn(decide ?? (async () => ({ ok: true as const, status: "approved" as const, redactedCount: 0 })));
  const api = {
    listWorkApprovals: list,
    onWorkApprovalsChanged: (handler: () => void) => { changed = handler; return () => { changed = null; }; },
    decideWorkPlan,
    decideWorkStage: vi.fn<AveApi["decideWorkStage"]>(),
    decideWorkJoin: vi.fn<AveApi["decideWorkJoin"]>(),
    openWorkBoardJoin: vi.fn<AveApi["openWorkBoardJoin"]>(),
  };
  return { api, list, decideWorkPlan, fireChanged: () => changed?.() };
}

function actions(overrides: Partial<WorkApprovalActions> = {}): WorkApprovalActions {
  return {
    acceptProposal: vi.fn(async () => ({ ok: true as const, itemId: 9 })),
    dismissProposal: vi.fn(async () => ({ ok: true as const })),
    runItem: vi.fn(),
    openRoutine: vi.fn(),
    acknowledgeRoutineFailure: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  };
}

function renderStack(api: ReturnType<typeof stubApi>["api"], extra: Partial<Parameters<typeof WorkApprovalStack>[0]> = {}) {
  return render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions()} now={() => NOW} {...extra} />);
}

describe("splitPlanSections", () => {
  it("splits a plan written under the four headings, and keeps anything else whole", () => {
    expect(splitPlanSections(STRUCTURED_PLAN)).toEqual({
      summary: "Retry failed payment webhooks.",
      steps: "1. Read the webhook handler.\n2. Add a retry queue.",
      changes: "src/webhooks/*",
      risks: "Duplicate deliveries; revert the queue commit.",
    });
    expect(splitPlanSections("Just do it.\n1. one\n2. two")).toBeNull();
    // Missing one heading is not a split plan.
    expect(splitPlanSections("## Summary\nx\n## Steps\ny\n## Risks\nz")).toBeNull();
  });

  it("ignores headings inside code fences, so model text cannot spoof a section", () => {
    const fenced = [
      "## Summary", "Run a script.",
      "## Steps", "```bash", "# Changes", "echo hi", "```",
      "~~~", "## Changes", "nothing to see", "~~~",
      "## Changes", "scripts/run.sh",
      "## Risks", "none",
    ].join("\n");
    expect(splitPlanSections(fenced)).toEqual({
      summary: "Run a script.",
      steps: "```bash\n# Changes\necho hi\n```\n~~~\n## Changes\nnothing to see\n~~~",
      changes: "scripts/run.sh",
      risks: "none",
    });
    // A fence left open swallows the rest, so the plan is shown whole.
    expect(splitPlanSections("## Summary\na\n## Steps\n```\n## Changes\nb\n## Risks\nc")).toBeNull();
  });

  it("treats a heading indented four spaces or a tab as code, not a section", () => {
    const indented = ["## Summary", "a", "## Steps", "    ## Changes", "    echo hi", "\t## Risks", "## Changes", "c", "## Risks", "d"].join("\n");
    expect(splitPlanSections(indented)).toEqual({
      summary: "a",
      steps: "    ## Changes\n    echo hi\n\t## Risks",
      changes: "c",
      risks: "d",
    });
    // Up to three spaces is still a heading.
    expect(splitPlanSections("## Summary\na\n   ## Steps\nb\n ## Changes\nc\n  ## Risks\nd")).not.toBeNull();
  });

  it("splits only the four second-level headings in the order the prompt asks for", () => {
    expect(splitPlanSections("# Summary\na\n# Steps\nb\n# Changes\nc\n# Risks\nd")).toBeNull();
    expect(splitPlanSections("### Summary\na\n### Steps\nb\n### Changes\nc\n### Risks\nd")).toBeNull();
    expect(splitPlanSections("## Summary\na\n## Changes\nc\n## Steps\nb\n## Risks\nd")).toBeNull();
  });
});

describe("확인 필요 — the plan card", () => {
  afterEach(() => cleanup());

  it("shows the agent's plan by heading and the host's facts apart from it", async () => {
    const { api } = stubApi(okList([plan({ revision: 1 })]));
    renderStack(api);
    const head = await screen.findByTestId("work-approval-head");
    expect(within(head).getByTestId("work-approval-kind").textContent).toBe("계획 승인");
    const agent = within(head).getByTestId("work-approval-plan-agent");
    expect(within(agent).getByTestId("work-approval-plan-section-steps").textContent).toContain("Add a retry queue.");
    expect(within(agent).getByTestId("work-approval-plan-section-risks").textContent).toContain("에이전트");
    const facts = within(head).getByTestId("work-approval-plan-facts");
    expect(facts.textContent).toContain(CHECKOUT.projectRoot);
    expect(facts.textContent).toContain("전체 도구");
    expect(facts.textContent).toContain("1번");
    expect(within(head).getByTestId("work-approval-plan-meta").textContent).toContain("12분 전");
  });

  it("shows an unstructured plan whole", async () => {
    const { api } = stubApi(okList([plan({ plan: "Just retry the webhooks." })]));
    renderStack(api);
    const agent = await screen.findByTestId("work-approval-plan-agent");
    expect(agent.textContent).toContain("Just retry the webhooks.");
    expect(within(agent).queryByTestId("work-approval-plan-section-steps")).toBeNull();
  });

  it("approves the stored plan by its run and hash, and shows the run starting", async () => {
    let settle!: () => void;
    const { api, decideWorkPlan } = stubApi(okList([plan()]), () => new Promise((resolve) => {
      settle = () => resolve({ ok: true as const, status: "approved" as const, redactedCount: 0 });
    }));
    renderStack(api);
    fireEvent.click(await screen.findByTestId("work-approval-plan-approve"));
    expect(decideWorkPlan).toHaveBeenCalledWith(4, { runId: "run-4", planHash: HASH, decision: "approve" });
    expect(screen.getByTestId("work-approval-plan-approve").textContent).toContain("실행 시작 중");
    expect((screen.getByTestId("work-approval-plan-reject") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => settle());
  });

  it("asks for a note before sending a plan back, without calling main", async () => {
    const { api, decideWorkPlan } = stubApi(okList([plan()]));
    renderStack(api);
    fireEvent.click(await screen.findByTestId("work-approval-plan-request-changes"));
    const note = screen.getByTestId("work-approval-plan-note");
    expect(note.getAttribute("aria-invalid")).toBe("true");
    // The missing note is drawn: the textarea's own invalid outline, not a colour-only border with no width.
    expect(note.className.split(/\s+/)).toEqual(expect.arrayContaining(["aria-invalid:outline", "aria-invalid:outline-destructive-fill"]));
    expect(note.className).not.toMatch(/(?:^|\s)border-destructive(?:\s|$)/);
    expect(document.activeElement).toBe(note);
    expect(screen.getByTestId("work-approval-plan-decision-error").textContent).toContain("무엇을 고칠지");
    expect(decideWorkPlan).not.toHaveBeenCalled();
    fireEvent.change(note, { target: { value: "Cover refunds too" } });
    fireEvent.click(screen.getByTestId("work-approval-plan-request-changes"));
    expect(decideWorkPlan).toHaveBeenCalledWith(4, { runId: "run-4", planHash: HASH, decision: "request_changes", note: "Cover refunds too" });
  });

  it("offers only re-planning or rejecting for a stale plan", async () => {
    const { api, decideWorkPlan } = stubApi(okList([plan({ stale: true })]));
    renderStack(api);
    expect((await screen.findByTestId("work-approval-plan-stale")).textContent).toContain("수정 요청으로 다시 계획");
    const approve = screen.getByTestId("work-approval-plan-approve");
    expect(approve.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(approve);
    expect(decideWorkPlan).not.toHaveBeenCalled();
  });

  it("says nothing ran when the decision could not be saved, and keeps the note for a retry", async () => {
    const { api } = stubApi(okList([plan()]), async () => { throw new Error("disk full"); });
    renderStack(api);
    const note = await screen.findByTestId("work-approval-plan-note");
    fireEvent.change(note, { target: { value: "looks right" } });
    fireEvent.click(screen.getByTestId("work-approval-plan-approve"));
    const error = await screen.findByTestId("work-approval-plan-decision-error");
    expect(error.textContent).toContain("아무것도 실행하지 않았습니다");
    expect((screen.getByTestId("work-approval-plan-note") as HTMLTextAreaElement).value).toBe("looks right");
    expect((screen.getByTestId("work-approval-plan-approve") as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers to clear a plan that is gone, and re-lists", async () => {
    const { api, list } = stubApi(okList([plan()]), async () => ({ ok: false as const, reason: "not_found" as const }));
    renderStack(api);
    fireEvent.click(await screen.findByTestId("work-approval-plan-reject"));
    const clear = await screen.findByTestId("work-approval-plan-clear");
    expect(screen.getByTestId("work-approval-plan-decision-error").textContent).toContain("삭제되어");
    const calls = list.mock.calls.length;
    fireEvent.click(clear);
    await waitFor(() => expect(list.mock.calls.length).toBe(calls + 1));
  });

  it("registers attention while a stored plan decision is actionable", async () => {
    const before = getOnboardingBlockerCount();
    renderStack(stubApi(okList([plan()])).api);
    await screen.findByTestId("work-approval-plan-approve");
    expect(getOnboardingBlockerCount()).toBe(before + 1);
    cleanup();
    expect(getOnboardingBlockerCount()).toBe(before);
  });

  it("puts a queued plan's decision behind expanding it", async () => {
    const { api, decideWorkPlan } = stubApi(okList([proposal({ arrivedAt: "2026-06-15T11:00:00.000Z" }), plan()]));
    renderStack(api);
    const row = await screen.findByTestId("work-approval-row");
    expect(within(row).queryByTestId("work-approval-plan-approve")).toBeNull();
    fireEvent.click(within(row).getByTestId("work-approval-row-title"));
    fireEvent.click(within(screen.getByTestId("work-approval-head")).getByTestId("work-approval-plan-approve"));
    expect(decideWorkPlan).toHaveBeenCalledTimes(1);
  });

  it("lists a re-planning plan after the decisions, dimmed and uncounted", async () => {
    const onCountChange = vi.fn();
    const { api } = stubApi(okList([
      // As main reports it after the first change request: the stored revision is still 0, and the plan being made is the second.
      plan({ key: "plan:5", itemId: 5, phase: "replanning", revision: 0, planNumber: 2, changeRequest: "Cover refunds", arrivedAt: "2026-06-15T10:00:00.000Z" }),
      proposal(),
    ]));
    renderStack(api, { onCountChange });
    const head = await screen.findByTestId("work-approval-head");
    expect(within(head).getByTestId("work-approval-title").textContent).toBe("Re-index the reports folder");
    expect(screen.getByTestId("work-approvals-count").textContent).toBe("1");
    const waiting = screen.getByTestId("work-approvals-replanning");
    expect(waiting.textContent).toContain("Cover refunds");
    expect(waiting.textContent).toContain("2번째 계획");
    expect(within(waiting).queryByRole("button", { name: /승인/ })).toBeNull();
    await waitFor(() => expect(onCountChange.mock.lastCall?.[0]).toBe(1));
    // The oldest arrival is the oldest counted item's: the re-planning plan arrived earlier but is not counted.
    expect(onCountChange.mock.lastCall?.[1]).toBe("2026-06-15T12:05:00.000Z");
  });
});

describe("확인 필요 — keys inside a field stay with the field", () => {
  afterEach(() => cleanup());

  it("does not take ↑ ↓ or Esc from the note", async () => {
    const { api } = stubApi(okList([plan(), proposal()]));
    renderStack(api);
    const note = await screen.findByTestId("work-approval-plan-note");
    note.focus();
    for (const key of ["ArrowUp", "ArrowDown", "Escape"]) {
      expect(fireEvent.keyDown(note, { key })).toBe(true);
      expect(document.activeElement).toBe(note);
    }
  });

  it("does not take ↑ ↓ from the project picker", async () => {
    const { api } = stubApi(okList([proposal()]));
    render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions()} now={() => NOW} showAllProjects />);
    const picker = await screen.findByTestId("work-approval-proposal-project");
    picker.focus();
    for (const key of ["ArrowUp", "ArrowDown"]) {
      expect(fireEvent.keyDown(picker, { key })).toBe(true);
      expect(document.activeElement).toBe(picker);
    }
  });

  it("still moves between rows with the arrow keys", async () => {
    const { api } = stubApi(okList([plan(), proposal()]));
    renderStack(api);
    const head = await screen.findByTestId("work-approval-head");
    head.focus();
    expect(fireEvent.keyDown(head, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("work-approval-row"));
  });
});

describe("확인 필요 — a popover target that is no longer listed", () => {
  afterEach(() => cleanup());

  it("focuses the card on top instead of leaving focus on the page body", async () => {
    const onFocusConsumed = vi.fn();
    const { api } = stubApi(okList([plan(), proposal()]));
    renderStack(api, { focusKey: "plan:999", onFocusConsumed });
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("work-approval-head")));
  });

  it("focuses the stack itself when nothing is left to review", async () => {
    const onFocusConsumed = vi.fn();
    const { api } = stubApi(okList([]));
    renderStack(api, { focusKey: "plan:999", onFocusConsumed });
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("work-approvals")));
  });
});

describe("확인 필요 — all projects", () => {
  afterEach(() => cleanup());

  const ALL = okList([
    plan({ key: "plan:1", itemId: 1, title: "Default plan", scope: { type: "project", projectRoot: "/work/default", isDefault: true } }),
    plan(),
    plan({ key: "plan:2", itemId: 2, title: "Handbook plan", scope: { type: "project", projectRoot: "/work/handbook", isDefault: false } }),
    proposal(),
  ]);

  it("asks main for every project and groups the items by project, the default first and the shared ones last", async () => {
    const { api, list } = stubApi((request) => ((request as { allProjects?: true }).allProjects ? ALL : okList([plan(), proposal()])));
    renderStack(api);
    await screen.findByTestId("work-approval-head");
    fireEvent.click(screen.getByTestId("work-approvals-mode-all"));
    await waitFor(() => expect(list).toHaveBeenLastCalledWith({ allProjects: true }));
    const groups = await screen.findAllByTestId("work-approvals-group");
    expect(groups.map((group) => group.getAttribute("data-group"))).toEqual(["/work/default", "/work/checkout", "/work/handbook", "shared"]);
    expect(within(groups[0]!).getByTestId("work-approvals-group-default")).toBeTruthy();
    // Selecting a row makes it the card.
    fireEvent.click(within(groups[2]!).getByTestId("work-approval-row-title"));
    expect(within(screen.getByTestId("work-approval-head")).getByTestId("work-approval-title").textContent).toBe("Handbook plan");
  });

  it("shows the first row of the grouped list as the card, the row Esc returns to", async () => {
    // The handbook plan arrived first, but the default project's group comes first.
    const list = okList([
      plan({ key: "plan:2", itemId: 2, title: "Handbook plan", arrivedAt: "2026-06-15T09:00:00.000Z", scope: { type: "project", projectRoot: "/work/handbook", isDefault: false } }),
      plan({ key: "plan:1", itemId: 1, title: "Default plan", scope: { type: "project", projectRoot: "/work/default", isDefault: true } }),
    ]);
    const { api } = stubApi(list);
    render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions()} now={() => NOW} showAllProjects />);
    const head = await screen.findByTestId("work-approval-head");
    expect(within(head).getByTestId("work-approval-title").textContent).toBe("Default plan");
    const rows = screen.getAllByTestId("work-approval-row");
    rows[1]!.focus();
    fireEvent.keyDown(rows[1]!, { key: "Escape" });
    expect(document.activeElement).toBe(rows[0]);
    expect(rows[0]!.getAttribute("data-approval-key")).toBe("plan:1");
    expect(within(screen.getByTestId("work-approval-head")).getByTestId("work-approval-title").textContent).toBe("Default plan");
  });

  it("lifts the row whose card is open out of its pending slot onto the plane, so the choice is a change of depth", async () => {
    const list = okList([
      plan({ key: "plan:2", itemId: 2, title: "Handbook plan", arrivedAt: "2026-06-15T09:00:00.000Z", scope: { type: "project", projectRoot: "/work/handbook", isDefault: false } }),
      plan({ key: "plan:1", itemId: 1, title: "Default plan", scope: { type: "project", projectRoot: "/work/default", isDefault: true } }),
    ]);
    const { api } = stubApi(list);
    render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions()} now={() => NOW} showAllProjects />);
    await screen.findByTestId("work-approval-head");
    const [chosen, waiting] = screen.getAllByTestId("work-approval-row");
    expect(chosen?.getAttribute("aria-current")).toBe("true");
    // The chosen row is a plane: no recess marker, so the runtime depth census counts it as convex, not as a pending slot.
    expect(chosen?.getAttribute("data-depth")).toBeNull();
    expect(chosen?.getAttribute("data-depth-role")).toBeNull();
    expect(chosen?.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-card", "shadow-(--depth-plane)"]));
    expect(chosen?.className).not.toMatch(/sink-soft|bg-accent/);
    // The row still waiting stays in its slot.
    expect(waiting?.getAttribute("aria-current")).toBeNull();
    expect(waiting?.getAttribute("data-depth")).toBe("sink-soft");
    expect(waiting?.getAttribute("data-depth-role")).toBe("pending");
    expect(waiting?.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-sink-soft", "shadow-(--depth-sink-soft)"]));
    // Choosing the other row moves the plane with it.
    fireEvent.click(within(waiting as HTMLElement).getByTestId("work-approval-row-title"));
    expect(waiting?.getAttribute("data-depth")).toBeNull();
    expect(chosen?.getAttribute("data-depth")).toBe("sink-soft");
  });

  it("asks which project an accepted proposal joins", async () => {
    const accept = vi.fn(async () => ({ ok: true as const, itemId: 9 }));
    const { api } = stubApi(okList([proposal()]));
    render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions({ acceptProposal: accept })} now={() => NOW} showAllProjects />);
    const picker = await screen.findByTestId("work-approval-proposal-project");
    fireEvent.change(picker, { target: { value: "/work/handbook" } });
    fireEvent.click(screen.getByTestId("work-approval-proposal-add"));
    await waitFor(() => expect(accept).toHaveBeenCalledWith("indexer:k:1", "/work/handbook"));
  });

  it("opens in all-projects mode on request and reports the request consumed", async () => {
    const onShowAllConsumed = vi.fn();
    const { api, list } = stubApi(ALL);
    renderStack(api, { showAllRequest: true, onShowAllConsumed });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith({ allProjects: true }));
    expect(onShowAllConsumed).toHaveBeenCalledTimes(1);
  });

  it("focuses a popover target only from the list of the project it was asked for, not a list still loading for the old one", async () => {
    let resolveNew!: (value: WorkApprovalListResult) => void;
    const list = vi.fn(async (request: unknown) => {
      const root = (request as { projectRoot?: string }).projectRoot;
      if (root === "/work/handbook") return new Promise<WorkApprovalListResult>((resolve) => { resolveNew = resolve; });
      return okList([proposal()]);
    });
    const api = {
      listWorkApprovals: list,
      onWorkApprovalsChanged: () => () => {},
      decideWorkPlan: vi.fn<AveApi["decideWorkPlan"]>(),
      decideWorkStage: vi.fn<AveApi["decideWorkStage"]>(),
      decideWorkJoin: vi.fn<AveApi["decideWorkJoin"]>(),
    openWorkBoardJoin: vi.fn<AveApi["openWorkBoardJoin"]>(),
    };
    const onFocusConsumed = vi.fn();
    const view = render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions()} now={() => NOW} onFocusConsumed={onFocusConsumed} />);
    await screen.findByTestId("work-approval-head");
    const handbook = { projectRoot: "/work/handbook", projectName: "team-handbook" };
    view.rerender(<WorkApprovalStack api={api} project={handbook} actions={actions()} now={() => NOW} focusKey="plan:2" onFocusConsumed={onFocusConsumed} />);
    expect(onFocusConsumed).not.toHaveBeenCalled();
    const target = plan({ key: "plan:2", itemId: 2, title: "Handbook plan", scope: { type: "project", projectRoot: "/work/handbook", isDefault: false } });
    await act(async () => resolveNew(okList([proposal(), target])));
    await waitFor(() => expect(onFocusConsumed).toHaveBeenCalledTimes(1));
    expect(within(screen.getByTestId("work-approval-head")).getByTestId("work-approval-title").textContent).toBe("Handbook plan");
  });
});


it("decides a workflow gate shown in the work approval stack using its displayed binding", async () => {
  const binding = { runId: "run-a", stageId: "report", attempt: 2, resultHash: HASH, outputHash: "e".repeat(64) };
  const { api } = stubApi(okList([{
    kind: "stage-gate", key: "stage:4", itemId: 4, title: "Report", scope: { type: "unscoped" },
    arrivedAt: "2026-06-15T12:00:00.000Z", result: "Parked stage result", binding,
  }]));
  api.decideWorkStage.mockResolvedValue({ ok: false, reason: "result_mismatch" });
  render(<WorkApprovalStack api={api} project={CHECKOUT} actions={actions()} now={() => NOW} />);
  expect(await screen.findByText("Parked stage result")).toBeVisible();
  expect(api.decideWorkStage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.approveStage") }));
  await waitFor(() => expect(api.decideWorkStage).toHaveBeenCalledExactlyOnceWith(4, { ...binding, decision: "approve" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(t("reasonCodes.result-mismatch"));
});

it("restores focus to the approval heading after a plan decision removes its card", async () => {
  let pending = true;
  const { api } = stubApi(() => okList(pending ? [plan()] : []));
  api.decideWorkPlan.mockImplementation(async () => {
    pending = false;
    return { ok: true, status: "approved", redactedCount: 0 };
  });
  renderStack(api);
  const approve = await screen.findByTestId("work-approval-plan-approve");
  approve.focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(approve).not.toBeInTheDocument());
  expect(screen.getByRole("heading", { name: t("workApprovals.title") })).toHaveFocus();
});

it("focuses the same plan's replanning row after requesting changes with another plan pending", async () => {
  const first = plan();
  const next = plan({ key: "plan:5", itemId: 5, runId: "run-5", title: "Review refund handling", arrivedAt: "2026-06-15T12:05:00.000Z" });
  const note = "Cover refunds too";
  let current = first;
  const { api, decideWorkPlan } = stubApi(() => okList([current, next]), async () => {
    current = { ...first, phase: "replanning", planNumber: 2, changeRequest: note };
    return { ok: true, status: "changes_requested", redactedCount: 0 };
  });
  renderStack(api);

  const requestChanges = await screen.findByTestId("work-approval-plan-request-changes");
  await userEvent.type(screen.getByTestId("work-approval-plan-note"), note);
  requestChanges.focus();
  await userEvent.keyboard("{Enter}");

  expect(decideWorkPlan).toHaveBeenCalledExactlyOnceWith(first.itemId, {
    runId: first.runId, planHash: first.planHash, decision: "request_changes", note,
  });
  const row = within(await screen.findByTestId("work-approvals-replanning")).getByRole("listitem");
  expect(requestChanges).not.toBeInTheDocument();
  expect(row).toHaveAttribute("data-approval-key", first.key);
  expect(screen.getByTestId("work-approval-head")).toHaveAttribute("data-approval-key", next.key);
  expect(screen.getByTestId("work-approvals-count")).toHaveTextContent("1");
  expect(row).toHaveFocus();
});

it("navigates from an all-projects summary without exposing plan controls", async () => {
  const { key, scope, title } = plan();
  const { api } = stubApi(okList([{ kind: "navigation", targetKind: "plan", key, scope, title, phase: "pending" }]));
  const onOpenApproval = vi.fn();
  renderStack(api, { showAllProjects: true, onOpenApproval });
  const open = await screen.findByRole("button", { name: t("workApprovals.openApproval") });
  expect(screen.queryByText("Retry failed payment webhooks.")).toBeNull();
  fireEvent.click(open);
  expect(onOpenApproval).toHaveBeenCalledExactlyOnceWith(key, CHECKOUT.projectRoot);
  expect(api.decideWorkPlan).not.toHaveBeenCalled();
});

it.each(["en", "ko"] as const)("uses the catalog for the approval navigation action in %s", async (locale) => {
  await loadLocaleMessages(locale);
  setLocale(locale);
  try {
    const { key, scope, title } = plan();
    const { api } = stubApi(okList([{ kind: "navigation", targetKind: "plan", key, scope, title, phase: "pending" }]));
    renderStack(api, { showAllProjects: true });
    const open = await screen.findByRole("button", { name: t("workApprovals.openApproval") });
    expect(open).not.toHaveTextContent("workApprovals.openApproval");
    expect(messages[locale]).toHaveProperty(["workApprovals.openApproval"]);
  } finally {
    cleanup();
    setLocale("en");
  }
});

it("keeps a navigation-only replanning row in the replanning section and out of the count", async () => {
  const { key, scope, title } = plan();
  const { api } = stubApi(okList([{ kind: "navigation", targetKind: "plan", key, scope, title, phase: "replanning" }], 0));
  const onOpenApproval = vi.fn();
  const onCountChange = vi.fn();
  try {
    renderStack(api, { showAllProjects: true, onOpenApproval, onCountChange });
    const waiting = within(await screen.findByTestId("work-approvals-replanning"));
    expect(waiting.getByText(title)).toBeVisible();
    expect(screen.queryByTestId("work-approvals-empty")).toBeNull();
    await waitFor(() => expect(onCountChange.mock.lastCall?.[0]).toBe(0));
    fireEvent.click(waiting.getByRole("button", { name: t("workApprovals.openApproval") }));
    expect(onOpenApproval).toHaveBeenCalledExactlyOnceWith(key, CHECKOUT.projectRoot);
  } finally {
    cleanup();
  }
});

it("focuses the replanning row in the destination project alongside a pending approval", async () => {
  const replanning = plan({ key: "plan:5", itemId: 5, title: "Revise refund handling", phase: "replanning" });
  const { key, scope, title } = replanning;
  const destination = deferred<WorkApprovalListResult>();
  const { api, list } = stubApi(request => (
    request && typeof request === "object" && "allProjects" in request
      ? okList([{ kind: "navigation", targetKind: "plan", key, scope, title, phase: "replanning" }], 0)
      : destination.promise
  ));
  const onCountChange = vi.fn();
  const onOpenApproval = vi.fn();
  const { rerender } = renderStack(api, {
    project: PROJECTS[2], showAllProjects: true, onOpenApproval, onCountChange,
  });

  const waiting = within(await screen.findByTestId("work-approvals-replanning"));
  fireEvent.click(waiting.getByRole("button", { name: t("workApprovals.openApproval") }));
  expect(onOpenApproval).toHaveBeenCalledExactlyOnceWith(key, CHECKOUT.projectRoot);
  rerender(<WorkApprovalStack api={api} actions={actions()} project={CHECKOUT} focusKey={key} onCountChange={onCountChange} />);
  expect(list).toHaveBeenLastCalledWith({ projectRoot: CHECKOUT.projectRoot });
  await act(async () => { destination.resolve(okList([plan(), replanning])); });
  expect(screen.getByText("Retry failed payment webhooks.", { exact: false })).toBeVisible();
  const row = within(screen.getByTestId("work-approvals-replanning")).getByRole("listitem");
  expect(row).toHaveTextContent(title);
  expect(row).toHaveTextContent(t("workApprovals.replanningFooter"));
  expect(onCountChange.mock.lastCall?.[0]).toBe(1);
  await waitFor(() => expect(row).toHaveFocus());
});
