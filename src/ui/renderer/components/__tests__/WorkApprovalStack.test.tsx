// @vitest-environment jsdom
/** The work board's 확인 필요 stack: proposals and routine attention from `ave:work-approvals:list`. Adding a proposal creates an ordinary
 * work item, and "추가하고 계획" runs that item's id through the host's plan/approve/execute flow; plugin text is never executable. */
import "../../../../../test/renderer/setup.js";
import { approvalRequest, approvalSurfaceStub, withApprovalSurface } from "../../../../../test/renderer/helpers.js";
import { HomeWorkApprovals } from "../project-home/HomeWorkApprovals.js";
import type { ApprovalRequest } from "../../types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { WorkBoardPanel } from "../WorkBoardPanel.js";
import { getOnboardingBlockerCount, subscribeOnboardingUnblocked } from "../../../../components/ui/modal-presence.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { WorkApprovalStack } from "../work-approvals/WorkApprovalStack.js";
import { workApprovalActions } from "../work-approvals/approval-actions.js";
import type { AveApi } from "../../types.js";
import type {
  RoutineAttentionApprovalView,
  WorkApprovalView,
  WorkProposalApprovalView,
} from "../../../../shared/work-approvals-types.js";

const PROJECT = { projectRoot: "/work/checkout", projectName: "checkout" };

function proposal(overrides: Partial<WorkProposalApprovalView> = {}): WorkProposalApprovalView {
  return {
    kind: "proposal",
    key: "proposal:indexer:stale-index:0123456789abcdef",
    scope: { type: "unscoped" },
    title: "Re-index the reports folder",
    arrivedAt: "2026-06-15T12:00:00.000Z",
    proposalId: "indexer:stale-index:0123456789abcdef",
    summary: "18 files changed since the last scan.",
    pluginLabel: "Indexer",
    priority: "high",
    expiresAt: "2026-06-22T12:00:00.000Z",
    state: "Last scanned 12 days ago; 18 files newer than the index.",
    evidence: [{ label: "Newest change", detail: "quarterly-summary.docx" }],
    blockers: [{ reason: "The share is disconnected", resolution: "Reconnect the share" }],
    ...overrides,
  };
}

function routine(overrides: Partial<RoutineAttentionApprovalView> = {}): RoutineAttentionApprovalView {
  return {
    kind: "routine-attention",
    key: "routine:r-1",
    scope: { type: "global" },
    title: "Weekday tests",
    arrivedAt: "2026-06-16T09:00:00.000Z",
    routineId: "r-1",
    reasons: ["plugins-missing"],
    missingPluginIds: ["mail"],
    ...overrides,
  };
}

function stubApi(items: WorkApprovalView[] = [proposal()], overrides: Partial<AveApi> = {}) {
  const changed = new Set<() => void>();
  const list = vi.fn(async () => ({ ok: true as const, items, total: items.length }));
  const listBoard = vi.fn(async () => ({ status: "ok" as const, items: [] }));
  const accept = vi.fn(async () => ({
    status: "accepted" as const,
    itemId: 7,
    item: {
      id: 7,
      title: "x",
      status: "planned" as const,
      status_resolved: "planned" as const,
      priority: "high" as const,
      created_at: "2026-06-15T12:00:00.000Z",
      updated_at: "2026-06-15T12:00:00.000Z",
    },
  }));
  const dismiss = vi.fn(async () => ({ status: "dismissed" as const, proposalId: "p" }));
  const run = vi.fn(async (_itemId: number) => ({ status: "completed" as const }));
  const noop = () => () => {};
  const api = {
    listWorkBoard: listBoard,
    listWorkApprovals: list,
    onWorkApprovalsChanged: (handler: () => void) => { changed.add(handler); return () => { changed.delete(handler); }; },
    acceptWorkProposal: accept,
    dismissWorkProposal: dismiss,
    runWorkBoardItem: run,
    onWorkBoardItemChanged: noop,
    onWorkBoardRunProgress: noop,
    onWorkBoardRunStarted: noop,
    onWorkBoardRunFinished: noop,
    onWorkBoardRunFailed: noop,
    ...overrides,
  } as unknown as AveApi;
  return { api, list, listBoard, accept, dismiss, run, fireChanged: () => { for (const handler of changed) handler(); } };
}

describe("Work Board — 확인 필요 stack", () => {
  afterEach(() => cleanup());

  it("asks for this project's items and shows the oldest as the card, with its source named", async () => {
    const { api, list } = stubApi([routine(), proposal()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    const head = await screen.findByTestId("work-approval-head");
    expect(list).toHaveBeenCalledWith({ projectRoot: PROJECT.projectRoot });
    expect(within(head).getByTestId("work-approval-title").textContent).toBe("Re-index the reports folder");
    expect(within(head).getByTestId("work-approval-source").textContent).toContain("Indexer");
    expect(within(head).getByTestId("work-approval-position").textContent).toBe("1 / 2");
    expect(screen.getAllByTestId("work-approval-row")).toHaveLength(1);
    expect(screen.getByTestId("work-approvals-tool-note")).toBeTruthy();
  });

  it("lifts the card on the signal halo, sinks the queue into grip-less pending slots and states the average wait", async () => {
    const { api } = stubApi([routine({
      reasons: ["run-failed"], missingPluginIds: undefined,
      failure: { kind: "error", firedAt: "2026-06-16T09:00:00.000Z", at: "2026-06-16T09:01:00.000Z", reason: "provider down" },
    }), proposal()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    const head = await screen.findByTestId("work-approval-head");
    const headClasses = head.className.split(/\s+/);
    expect(headClasses).toContain("shadow-[var(--depth-plane),var(--signal-halo)]");
    // No border and no resting ring: the focus ring is the card's only ring.
    expect(headClasses.filter((token) => /^(?:border|ring|shadow-e)/.test(token))).toEqual([]);
    expect(head.getAttribute("data-signal")).toBe("approval");
    const row = screen.getByTestId("work-approval-row");
    expect(row.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-sink-soft", "shadow-(--depth-sink-soft)"]));
    expect(row.getAttribute("data-depth")).toBe("sink-soft");
    expect(row.getAttribute("data-depth-role")).toBe("pending");
    // The slot alone marks the wait: no drag grip on rows that do not drag.
    expect(within(row).queryByTestId("work-approval-row-grip")).toBeNull();
    expect(row.querySelector("svg.lucide-grip-vertical")).toBeNull();
    // The queued failed routine keeps its danger bar and a solid danger chip; the other kinds are plain words. No chip
    // draws a foreground edge.
    expect(row.className).toContain("border-l-destructive");
    const routineChip = within(row).getByTestId("work-approval-kind").className.split(/\s+/);
    expect(routineChip).toEqual(expect.arrayContaining(["bg-destructive", "text-destructive-foreground"]));
    expect(routineChip.filter((token) => token.includes("/"))).toEqual([]);
    const headChip = within(head).getByTestId("work-approval-kind").className;
    expect(headChip).not.toMatch(/border-primary/);
    expect(headChip.split(/\s+/).filter((token) => token.startsWith("bg-"))).toEqual([]);
    expect(screen.getByTestId("work-approvals-average-wait").textContent).toMatch(/^평균 대기 \d+(?:분|시간|일)$|^평균 대기 1분 미만$/);
    expect(screen.getByTestId("work-approvals-footer").textContent).toContain(screen.getByTestId("work-approvals-keyboard-legend").textContent);
    // The total is the filled signal badge, named in words.
    const count = screen.getByTestId("work-approvals-count");
    expect(count.className.split(/\s+/)).toEqual(expect.arrayContaining(["bg-signal-fill", "text-signal-foreground"]));
    expect(count.getAttribute("data-signal")).toBe("approval");
    expect(count.getAttribute("aria-label")).toBe("확인 필요 2");
  });

  it("leaves the average wait out when no listed item carries an arrival time", async () => {
    const { api } = stubApi([routine({ arrivedAt: null })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    await screen.findByTestId("work-approval-head");
    expect(screen.queryByTestId("work-approvals-average-wait")).toBeNull();
    expect(screen.getByTestId("work-approvals-footer").textContent).toBe(screen.getByTestId("work-approvals-keyboard-legend").textContent);
  });

  it("names a briefing proposal as the briefing's, not a plugin's", async () => {
    const { api } = stubApi([proposal({ proposalId: "ave.briefing:follow-up:abc", pluginLabel: "Briefing" })]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    expect((await screen.findByTestId("work-approval-source")).textContent).not.toContain("Briefing");
  });

  it("expands into state, evidence and blockers", async () => {
    const { api } = stubApi();
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-expand"));
    expect(screen.getByTestId("work-approval-proposal-state").textContent).toContain("Last scanned");
    expect(screen.getByTestId("work-approval-proposal-evidence").textContent).toContain("quarterly-summary.docx");
    expect(screen.getByTestId("work-approval-proposal-blockers").textContent).toContain("Reconnect the share");
  });

  it("add and plan accepts into this project, then runs the new item's id", async () => {
    const { api, accept, run } = stubApi();
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-add-plan"));
    await waitFor(() => expect(run).toHaveBeenCalled());
    expect(accept).toHaveBeenCalledWith("indexer:stale-index:0123456789abcdef", PROJECT.projectRoot);
    expect(run.mock.calls[0]?.[0]).toBe(7);
  });

  it("on the project home, add and plan accepts into the project and hands the new item to the host to run", async () => {
    const { api, accept, run } = stubApi();
    const afterAccept = vi.fn(async () => {});
    const runItem = vi.fn();
    const actions = workApprovalActions(api, { afterAccept, runItem, openRoutine: vi.fn() });
    render(withApprovalSurface(<WorkApprovalStack api={api} project={PROJECT} actions={actions} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-add-plan"));
    await waitFor(() => expect(runItem).toHaveBeenCalledWith(7));
    expect(accept).toHaveBeenCalledWith("indexer:stale-index:0123456789abcdef", PROJECT.projectRoot);
    expect(afterAccept).toHaveBeenCalledTimes(1);
    // The home starts nothing itself: the board, handed the item, runs it on its own run state.
    expect(run).not.toHaveBeenCalled();
  });

  it("runs an item another surface hands the board, once, and reports the request consumed", async () => {
    const { api, run } = stubApi([]);
    const onRequestConsumed = vi.fn();
    const view = render(withApprovalSurface(
      <WorkBoardPanel api={api} project={PROJECT} request={{ kind: "run", itemId: 7 }} onRequestConsumed={onRequestConsumed} />,
    ));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0]?.[0]).toBe(7);
    expect(onRequestConsumed).toHaveBeenCalledTimes(1);
    view.rerender(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} request={null} onRequestConsumed={onRequestConsumed} />));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("add accepts without running", async () => {
    const { api, accept, run } = stubApi();
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-add"));
    await waitFor(() => expect(accept).toHaveBeenCalled());
    expect(run).not.toHaveBeenCalled();
  });

  it("close dismisses without creating anything", async () => {
    const { api, accept, dismiss, run } = stubApi();
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-dismiss"));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("indexer:stale-index:0123456789abcdef"));
    expect(accept).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("says why when the store refuses an accept, and runs nothing", async () => {
    const { api, run } = stubApi([proposal()], {
      acceptWorkProposal: vi.fn(async () => ({ status: "invalid" as const, reason: "item limit reached" })),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-add-plan"));
    expect((await screen.findByTestId("work-approval-action-error")).textContent).toContain("item limit reached");
    expect(run).not.toHaveBeenCalled();
  });

  it("says in words that the item could not be added while no row id can be issued", async () => {
    const { api, run } = stubApi([proposal()], {
      acceptWorkProposal: vi.fn(async () => ({ status: "invalid" as const, reason: "work-item-ids-unavailable" })),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-add"));
    const error = await screen.findByTestId("work-approval-action-error");
    expect(error.textContent).toContain("항목을 추가할 수 없습니다. 항목 번호가 두 번 쓰이지 않도록 기록하는 워크플로 실행 파일을 지금 읽거나 저장할 수 없습니다. Ave가 검토를 요청하면 검토한 뒤 다시 시도하세요.");
    expect(error.textContent).not.toContain("work-item-ids-unavailable");
    expect(run).not.toHaveBeenCalled();
  });

  it("names a missing proposal in words, not by its status code", async () => {
    const { api } = stubApi([proposal()], {
      dismissWorkProposal: vi.fn(async () => ({ status: "not_found" as const, proposalId: "p" })),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approval-proposal-dismiss"));
    const error = await screen.findByTestId("work-approval-action-error");
    expect(error.textContent).toContain("더 이상 없습니다");
    expect(error.textContent).not.toContain("not_found");
  });

  it("routine attention names the missing plugins and opens the schedule on that routine", async () => {
    const onOpenRoutine = vi.fn();
    const { api } = stubApi([routine()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} onOpenRoutine={onOpenRoutine} />));
    expect((await screen.findByTestId("work-approval-routine-reason")).textContent).toContain("mail");
    expect(screen.getByTestId("work-approval-shared")).toBeTruthy();
    fireEvent.click(screen.getByTestId("work-approval-routine-open"));
    expect(onOpenRoutine).toHaveBeenCalledWith("r-1");
  });

  it("shows a busy skeleton until the first result, then the empty state", async () => {
    let resolve!: (value: unknown) => void;
    const { api } = stubApi([], {
      listWorkApprovals: vi.fn(() => new Promise((r) => { resolve = r; })),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    expect(screen.getByTestId("work-approvals-loading").getAttribute("aria-busy")).toBe("true");
    await act(async () => resolve({ ok: true, items: [], total: 0 }));
    expect(await screen.findByTestId("work-approvals-empty")).toBeTruthy();
  });

  it("shows the source error instead of an empty list", async () => {
    const { api } = stubApi([], {
      listWorkApprovals: vi.fn(async () => ({ ok: false, error: "work-approvals-source-unavailable", source: "proposal" })),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    expect(await screen.findByTestId("work-approvals-error")).toBeTruthy();
    expect(screen.queryByTestId("work-approvals-empty")).toBeNull();
  });

  it("re-lists when main says a source changed", async () => {
    const items = [proposal()];
    const { api, list, listBoard, fireChanged } = stubApi(items);
    const { unmount } = render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    await screen.findByTestId("work-approval-head");
    const before = list.mock.calls.length;
    const boardBefore = listBoard.mock.calls.length;
    items[0] = proposal({ title: "Updated work proposal" });
    await act(async () => fireChanged());
    await waitFor(() => expect(list.mock.calls.length).toBe(before + 1));
    expect(listBoard).toHaveBeenCalledTimes(boardBefore + 1);
    expect(screen.getByTestId("work-approval-title").textContent).toBe("Updated work proposal");
    unmount();
    await act(async () => fireChanged());
    expect(list).toHaveBeenCalledTimes(before + 1);
    expect(listBoard).toHaveBeenCalledTimes(boardBefore + 1);
  });

  it("offers kind filters only for a long list", async () => {
    const many = [
      ...Array.from({ length: 4 }, (_, i) => proposal({ key: `proposal:p${i}`, proposalId: `indexer:k:p${i}`, arrivedAt: `2026-06-1${i}T00:00:00.000Z` })),
      routine({ key: "routine:a", routineId: "a" }),
      routine({ key: "routine:b", routineId: "b", arrivedAt: "2026-06-19T00:00:00.000Z" }),
    ];
    const { api } = stubApi(many);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    fireEvent.click(await screen.findByTestId("work-approvals-filter-routine-attention"));
    expect(screen.getByTestId("work-approval-head").getAttribute("data-approval-key")).toBe("routine:a");
    expect(screen.getAllByTestId("work-approval-row")).toHaveLength(1);

    cleanup();
    const few = stubApi([proposal(), routine()]);
    render(withApprovalSurface(<WorkBoardPanel api={few.api} project={PROJECT} />));
    await screen.findByTestId("work-approval-head");
    expect(screen.queryByTestId("work-approvals-filters")).toBeNull();
  });

  it("moves focus with the arrow keys, expands a row with Enter, and decides only on a button press", async () => {
    const { api, accept, dismiss } = stubApi([proposal(), routine()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    const head = await screen.findByTestId("work-approval-head");
    head.focus();
    fireEvent.keyDown(head, { key: "ArrowDown" });
    const row = screen.getByTestId("work-approval-row");
    expect(document.activeElement).toBe(row);
    fireEvent.keyDown(row, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("work-approval-head").getAttribute("data-approval-key")).toBe("routine:r-1"));
    fireEvent.keyDown(screen.getByTestId("work-approval-head"), { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("work-approval-head").getAttribute("data-approval-key")).toBe(proposal().key));
    expect(accept).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("brings a popover target to the card once, then reports it consumed", async () => {
    const onApprovalFocusConsumed = vi.fn();
    const { api } = stubApi([proposal(), routine()]);
    render(withApprovalSurface(
      <WorkBoardPanel api={api} project={PROJECT} approvalFocusKey="routine:r-1" onApprovalFocusConsumed={onApprovalFocusConsumed} />,
    ));
    await waitFor(() => expect(screen.getByTestId("work-approval-head").getAttribute("data-approval-key")).toBe("routine:r-1"));
    expect(onApprovalFocusConsumed).toHaveBeenCalledTimes(1);
  });
});

describe("Work Board — narrow width", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("releases the proposal hold on Overview and restores it on Approvals at 760px", async () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    const parked = approvalRequest({
      id: "parked", sessionId: "stage", toolName: "read_file",
      runStage: { stageId: "gather", stageName: "Gather", runAllowOffered: false },
      workBoardProjectApproval: { projectRoot: PROJECT.projectRoot, itemId: 11, parked: true },
    }) as unknown as ApprovalRequest;
    const surface = { ...approvalSurfaceStub(), queue: [parked] };
    const { api } = stubApi([], {
      getWorkBoardItem: vi.fn(async () => ({ status: "found", item: { id: 11, title: "Quarterly report" } })) as unknown as AveApi["getWorkBoardItem"],
    });
    const board = render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />, surface));
    await act(async () => {
      for (const callback of callbacks) callback([{ contentRect: { width: 760 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    const approvals = screen.getByTestId("work-board-tab-approvals");
    const region = screen.getByTestId("work-board-approvals-region");
    const lane = await within(region).findByTestId(TEST_IDS.approvalLaneCard);
    expect(approvals).toHaveAttribute("aria-selected", "true");
    expect(getOnboardingBlockerCount()).toBe(1);

    const released = vi.fn();
    const unsubscribe = subscribeOnboardingUnblocked(released);
    try {
      await act(async () => { fireEvent.click(screen.getByTestId("work-board-tab-overview")); });
      expect(region).toHaveAttribute("hidden");
      expect(region).toContainElement(lane);
      expect(getOnboardingBlockerCount()).toBe(0);
      expect(released).toHaveBeenCalledOnce();

      await act(async () => { fireEvent.click(approvals); });
      expect(region).not.toHaveAttribute("hidden");
      expect(region).toContainElement(lane);
      expect(getOnboardingBlockerCount()).toBe(1);
      expect(released).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      board.unmount();
    }
    expect(getOnboardingBlockerCount()).toBe(0);
  });

  it("switches to tabs below 900px and opens 확인 필요 first while it has items", async () => {
    // Every observer hears the resize: the board's width observer and the scope track's plate.
    const callbacks: ResizeObserverCallback[] = [];
    const callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => { for (const cb of callbacks) cb(entries, observer); };
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    const { api } = stubApi([proposal()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    await screen.findByTestId("work-approval-head");
    await act(async () => callback?.([{ contentRect: { width: 760 } } as ResizeObserverEntry], {} as ResizeObserver));

    expect(screen.getByTestId("work-board-tab-approvals").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("work-board-tab-approvals").textContent).toContain("1");
    expect(screen.queryByTestId("work-board-column-planned")).toBeNull();
    fireEvent.click(screen.getByTestId("work-board-tab-overview"));
    // The overview shows one status lane at a time below 900px (livestep case 14); 진행 중 first.
    expect(screen.getByTestId("work-board-status-tabs")).toBeTruthy();
    expect(within(screen.getByTestId("work-board-status-tabs")).getAllByRole("tab").map((tab) => tab.getAttribute("data-testid"))).toEqual([
      "work-board-tab-planned", "work-board-tab-in-progress", "work-board-tab-review", "work-board-tab-completed",
    ]);
    expect(screen.getByTestId("work-board-column-in-progress")).toBeTruthy();
    fireEvent.click(screen.getByTestId("work-board-tab-planned"));
    expect(screen.getByTestId("work-board-column-planned")).toBeTruthy();
    fireEvent.click(screen.getByTestId("work-board-tab-review"));
    expect(screen.getByTestId("work-board-column-review")).toBeTruthy();
    expect(screen.queryByTestId("work-board-column-planned")).toBeNull();
    expect((screen.getByTestId("work-board-approvals-region") as HTMLElement).hidden).toBe(true);
  });

  it("counts the tab and opens it when the panel turns narrow before the first list response", async () => {
    // Every observer hears the resize: the board's width observer and the scope track's plate.
    const callbacks: ResizeObserverCallback[] = [];
    const callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => { for (const cb of callbacks) cb(entries, observer); };
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    let resolve!: (value: unknown) => void;
    const { api } = stubApi([proposal()], {
      listWorkApprovals: vi.fn(() => new Promise((r) => { resolve = r; })),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    // Narrow before the list answers: overview first, with the stack still subscribed behind it.
    await act(async () => callback?.([{ contentRect: { width: 760 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(screen.getByTestId("work-board-tab-overview").getAttribute("aria-selected")).toBe("true");

    await act(async () => resolve({ ok: true, items: [proposal()], total: 1 }));
    expect(screen.getByTestId("work-board-tab-approvals").textContent).toContain("1");
    expect(screen.getByTestId("work-board-tab-approvals").getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByTestId("work-approval-head")).toBeTruthy();
  });

  it("orders the tabs [개요 | 확인 필요 N]", async () => {
    // Every observer hears the resize: the board's width observer and the scope track's plate.
    const callbacks: ResizeObserverCallback[] = [];
    const callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => { for (const cb of callbacks) cb(entries, observer); };
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    const { api } = stubApi([proposal()]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    await screen.findByTestId("work-approval-head");
    await act(async () => callback?.([{ contentRect: { width: 760 } } as ResizeObserverEntry], {} as ResizeObserver));
    const tabs = within(screen.getByTestId("work-board-tabs")).getAllByRole("tab").map((tab) => tab.getAttribute("data-testid"));
    expect(tabs).toEqual(["work-board-tab-overview", "work-board-tab-approvals"]);
  });

  it("stores no tab choice for a focus request in the wide layout, so a later shrink with nothing to review opens overview", async () => {
    // Every observer hears the resize: the board's width observer and the scope track's plate.
    const callbacks: ResizeObserverCallback[] = [];
    const callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => { for (const cb of callbacks) cb(entries, observer); };
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    const items: WorkApprovalView[] = [proposal()];
    const { api, fireChanged } = stubApi(items);
    const { rerender } = render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));
    await screen.findByTestId("work-approval-head");
    await act(async () => callback?.([{ contentRect: { width: 1200 } } as ResizeObserverEntry], {} as ResizeObserver));
    rerender(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} approvalFocusKey={proposal().key} />));
    rerender(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} approvalFocusKey={null} />));
    // The item is handled elsewhere, then the window shrinks.
    items.splice(0, items.length);
    await act(async () => fireChanged());
    await waitFor(() => expect(screen.queryByTestId("work-approval-head")).toBeNull());
    await act(async () => callback?.([{ contentRect: { width: 760 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(screen.getByTestId("work-board-tab-overview").getAttribute("aria-selected")).toBe("true");
  });

  it("switches to 확인 필요 for a popover focus request made while the overview tab is open", async () => {
    // Every observer hears the resize: the board's width observer and the scope track's plate.
    const callbacks: ResizeObserverCallback[] = [];
    const callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => { for (const cb of callbacks) cb(entries, observer); };
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    const items = [proposal(), routine()];
    const { api } = stubApi(items);
    const onApprovalFocusConsumed = vi.fn();
    const { rerender } = render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} onApprovalFocusConsumed={onApprovalFocusConsumed} />));
    await screen.findByTestId("work-approval-head");
    await act(async () => callback?.([{ contentRect: { width: 760 } } as ResizeObserverEntry], {} as ResizeObserver));
    fireEvent.click(screen.getByTestId("work-board-tab-overview"));
    expect((screen.getByTestId("work-board-approvals-region") as HTMLElement).hidden).toBe(true);

    rerender(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} approvalFocusKey="routine:r-1" onApprovalFocusConsumed={onApprovalFocusConsumed} />));
    await waitFor(() => expect(screen.getByTestId("work-board-tab-approvals").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(onApprovalFocusConsumed).toHaveBeenCalledTimes(1));
    expect(within(screen.getByTestId("work-approval-head")).getByTestId("work-approval-title").textContent).toBe("Weekday tests");
  });
});

// Carried over from the retired proposals-band suite: the board's count and column layout do not depend on that band.
describe("Work Board — count and columns beside the 확인 필요 stack", () => {
  afterEach(() => cleanup());

  it("shows the item count without a quota", async () => {
    const item = {
      id: 1,
      title: "first",
      status: "planned" as const,
      status_resolved: "planned" as const,
      priority: "medium" as const,
      created_at: "2026-06-15T12:00:00.000Z",
      updated_at: "2026-06-15T12:00:00.000Z",
    };
    const { api } = stubApi([proposal()], {
      listWorkBoard: async () => ({ status: "ok" as const, items: [item, { ...item, id: 2, title: "second" }] }),
    } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    await waitFor(() => expect(screen.getByTestId("work-board-item-count").textContent).toBe("2개"));
  });

  // jsdom does no layout, so this pins the classes that decide it; the heights themselves were measured in the running app.
  it("gives all four lifecycle columns a floor and lets them fill beside the approval stack", async () => {
    const { api } = stubApi();
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    await screen.findByTestId("work-approval-head");
    const columns = screen.getByTestId("work-board-columns");
    // The column count follows the board's width, not the window's, so a split tile stacks like a narrow window.
    expect(columns.parentElement?.classList.contains("@container")).toBe(true);
    const grid = columns.className.split(/\s+/);
    expect(grid.some((c) => c.startsWith("sm:"))).toBe(false);
    // min-h-0 here let the grid take the whole deficit and squash the columns to their headers.
    expect(grid).not.toContain("min-h-0");
    expect(grid).toEqual(expect.arrayContaining(["flex-1", "auto-rows-[20rem]", "@2xl:min-h-[20rem]", "@2xl:grid-cols-4"]));

    const laneIds = ["work-board-column-planned", "work-board-column-in-progress", "work-board-column-review", "work-board-column-completed"];
    expect(Array.from(columns.children).map((column) => column.getAttribute("data-testid"))).toEqual(laneIds);
    for (const id of laneIds) {
      const column = screen.getByTestId(id);
      expect(column.parentElement).toBe(screen.getByTestId("work-board-columns"));
      // The list scrolls inside the height the grid gives it; a floor of its own would be clipped by the section.
      const list = screen.getByTestId(`${id}-list`);
      expect(column.contains(list)).toBe(true);
      expect(list.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-h-0", "flex-1"]));
    }
  });
});

describe("Work Board — failed routine runs in 확인 필요", () => {
  afterEach(() => cleanup());

  const failed = routine({
    reasons: ["run-failed"],
    missingPluginIds: undefined,
    failure: { kind: "error", firedAt: "2026-06-16T09:00:00.000Z", at: "2026-06-16T09:01:00.000Z", reason: "provider down" },
  });

  it("names the failure and acknowledges exactly the fire it shows", async () => {
    const acknowledge = vi.fn(async () => ({ ok: true as const }));
    const { api } = stubApi([failed], { acknowledgeRoutineFailure: acknowledge } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    const head = await screen.findByTestId("work-approval-head");
    expect(within(head).getByTestId("work-approval-kind").textContent).toBe("루틴 실패");
    expect(within(head).getByTestId("work-approval-routine-reason").textContent).toContain("provider down");
    fireEvent.click(within(head).getByTestId("work-approval-routine-acknowledge"));
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith("r-1", "2026-06-16T09:00:00.000Z"));
    expect(screen.queryByTestId("work-approval-action-error")).toBeNull();
  });

  it("re-lists on a stale acknowledgement, says the state changed, and drops the error once the failure is gone", async () => {
    const acknowledge = vi.fn(async () => ({ ok: false as const, error: "routine-failure-stale" }));
    const items: WorkApprovalView[] = [failed, proposal()];
    const { api, list } = stubApi(items, { acknowledgeRoutineFailure: acknowledge } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    const ack = await screen.findByTestId("work-approval-routine-acknowledge");
    const calls = list.mock.calls.length;
    // The failure was already cleared elsewhere: the re-list returns the routine without it.
    items.splice(0, 1, routine({ reasons: ["plugins-missing"] }));
    fireEvent.click(ack);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(screen.queryByTestId("work-approval-routine-acknowledge")).toBeNull());
    expect(screen.queryByTestId("work-approval-action-error")).toBeNull();
  });

  it("shows the stale refusal in words while the card still shows that failure", async () => {
    const acknowledge = vi.fn(async () => ({ ok: false as const, error: "routine-failure-stale" }));
    const { api } = stubApi([failed], { acknowledgeRoutineFailure: acknowledge } as Partial<AveApi>);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    fireEvent.click(await screen.findByTestId("work-approval-routine-acknowledge"));
    const error = await screen.findByTestId("work-approval-action-error");
    expect(error.textContent).toContain("상태가 바뀌어");
    expect(error.textContent).not.toContain("routine-failure-stale");
  });

  it("names a shutdown timeout and offers no acknowledgement for a configuration problem", async () => {
    const { api } = stubApi([
      routine({ key: "routine:r-2", routineId: "r-2", reasons: ["run-failed"], missingPluginIds: undefined, failure: { kind: "shutdown-timeout", firedAt: "2026-06-15T09:00:00.000Z", at: "2026-06-15T09:00:30.000Z" }, arrivedAt: "2026-06-15T09:00:30.000Z" }),
      routine(),
    ]);
    render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />));

    const head = await screen.findByTestId("work-approval-head");
    expect(within(head).getByTestId("work-approval-routine-reason").textContent).toContain("제시간에");
    expect(within(head).getByTestId("work-approval-routine-acknowledge")).toBeTruthy();
    const row = screen.getAllByTestId("work-approval-row")[0]!;
    expect(within(row).getByTestId("work-approval-routine-open")).toBeTruthy();
    expect(within(row).queryByTestId("work-approval-routine-acknowledge")).toBeNull();
  });
});

describe("확인 필요 — a routine the user can settle is the signal; only a broken run is danger", () => {
  afterEach(() => cleanup());

  const missing = routine({ key: "routine:missing", routineId: "missing", title: "Mail digest" });
  const blocked = routine({
    key: "routine:blocked", routineId: "blocked", title: "Dependency check", reasons: ["run-failed"], missingPluginIds: undefined,
    failure: { kind: "error", firedAt: "2026-06-16T08:00:00.000Z", at: "2026-06-16T08:01:00.000Z", reason: "routine-tool-calls-blocked" },
  });
  const broken = routine({
    key: "routine:broken", routineId: "broken", title: "Ledger", reasons: ["run-failed"], missingPluginIds: undefined,
    failure: { kind: "error", firedAt: "2026-06-16T07:00:00.000Z", at: "2026-06-16T07:01:00.000Z", reason: "provider down" },
  });

  const chipOf = (title: string) => {
    const card = screen.getAllByText(title)[0]?.closest("[data-approval-key]") as HTMLElement | null;
    if (!card) throw new Error(`no card ${title}`);
    return { card, chip: within(card).getByTestId("work-approval-kind") };
  };

  for (const host of ["board", "home"] as const) {
    it(`draws missing plugins and a blocked run as needs-you and a provider failure as danger, on the ${host}`, async () => {
      const { api } = stubApi([broken, blocked, missing]);
      render(withApprovalSurface(host === "board"
        ? <WorkBoardPanel api={api} project={PROJECT} />
        : <HomeWorkApprovals api={api} project={PROJECT} allProjects={false} actions={workApprovalActions(api, { afterAccept: async () => {}, runItem: vi.fn(), openRoutine: vi.fn() })} onOpenApproval={vi.fn()} />));
      await screen.findByTestId("work-approval-head");
      for (const title of ["Mail digest", "Dependency check"]) {
        const { card, chip } = chipOf(title);
        expect(chip.getAttribute("data-signal")).toBe("routine");
        expect(chip.className).toContain("bg-signal-wash");
        expect(chip.className).not.toContain("bg-destructive");
        expect(chip.textContent).toBe("루틴 주의");
        expect(card.className).not.toContain("border-l-destructive");
      }
      const { card, chip } = chipOf("Ledger");
      expect(chip.getAttribute("data-signal")).toBeNull();
      expect(chip.className).toContain("bg-destructive");
      expect(chip.textContent).toBe("루틴 실패");
      expect(card.className).toContain("border-l-destructive");
    });
  }

  it("counts the same parked tool approvals on the home as on the board", async () => {
    const parked = (id: string, itemId: number, projectRoot: string) => approvalRequest({
      id, sessionId: `stage-${id}`, toolName: "read_file",
      runStage: { stageId: "gather", stageName: "Gather", runAllowOffered: false },
      workBoardProjectApproval: { projectRoot, itemId, parked: true },
    }) as unknown as ApprovalRequest;
    const surface = { ...approvalSurfaceStub(), queue: [parked("a", 11, PROJECT.projectRoot), parked("b", 11, PROJECT.projectRoot), parked("c", 12, "/work/other")] };
    const { api } = stubApi([proposal()], {
      getWorkBoardItem: vi.fn(async () => ({ status: "found", item: { id: 11, title: "Quarterly report" } })) as unknown as AveApi["getWorkBoardItem"],
    });
    const actions = workApprovalActions(api, { afterAccept: async () => {}, runItem: vi.fn(), openRoutine: vi.fn() });
    const home = render(withApprovalSurface(<HomeWorkApprovals api={api} project={PROJECT} allProjects={false} actions={actions} onOpenApproval={vi.fn()} />, surface));
    await waitFor(() => expect(home.getByTestId("work-approvals-count").textContent).toBe("3"));
    expect(await home.findByText("Quarterly report")).toBeTruthy();
    home.unmount();
    const board = render(withApprovalSurface(<WorkBoardPanel api={api} project={PROJECT} />, surface));
    await waitFor(() => expect(board.getByTestId("work-approvals-count").textContent).toBe("3"));
  });

  for (const host of ["home", "board"] as const) {
    it(`counts every project's parked tool approvals in all-projects mode and the project's in project mode, on the ${host}`, async () => {
      const parked = (id: string, itemId: number, projectRoot: string) => approvalRequest({
        id, sessionId: `stage-${id}`, toolName: "read_file",
        runStage: { stageId: "gather", stageName: "Gather", runAllowOffered: false },
        workBoardProjectApproval: { projectRoot, itemId, parked: true },
      }) as unknown as ApprovalRequest;
      const surface = { ...approvalSurfaceStub(), queue: [parked("a", 11, PROJECT.projectRoot), parked("b", 11, PROJECT.projectRoot), parked("c", 12, "/work/other")] };
      const { api } = stubApi([], {
        listWorkApprovals: vi.fn(async () => ({ ok: true as const, items: [], total: 0, projects: [{ ...PROJECT, isDefault: true }, { projectRoot: "/work/other", projectName: "other", isDefault: false }] })) as unknown as AveApi["listWorkApprovals"],
        getWorkBoardItem: vi.fn(async (id: number) => ({ status: "found", item: { id, title: `Item ${id}` } })) as unknown as AveApi["getWorkBoardItem"],
      });
      const actions = workApprovalActions(api, { afterAccept: async () => {}, runItem: vi.fn(), openRoutine: vi.fn() });
      render(withApprovalSurface(host === "home"
        ? <HomeWorkApprovals api={api} project={PROJECT} allProjects={false} actions={actions} onOpenApproval={vi.fn()} />
        : <WorkBoardPanel api={api} project={PROJECT} />, surface));
      await waitFor(() => expect(screen.getByTestId("work-approvals-count").textContent).toBe("2"));
      fireEvent.click(screen.getByTestId("work-approvals-mode-all"));
      await waitFor(() => expect(screen.getByTestId("work-approvals-count").textContent).toBe("3"));
      expect(await screen.findByText("Item 12")).toBeTruthy();
      fireEvent.click(screen.getByTestId("work-approvals-mode-project"));
      await waitFor(() => expect(screen.getByTestId("work-approvals-count").textContent).toBe("2"));
      expect(screen.queryByText("Item 12")).toBeNull();
    });
  }

  it("spells hidden characters in an all-projects group's project name", async () => {
    const item: WorkApprovalView = {
      kind: "plan", key: "plan:1", scope: { type: "project", projectRoot: PROJECT.projectRoot, isDefault: false }, title: "Plan", arrivedAt: "2026-06-15T12:00:00.000Z",
      itemId: 1, runId: "run-1", planHash: "hash", plan: "Do it.", revision: 0, planNumber: 1, phase: "pending", stale: false,
    };
    const { api } = stubApi([item], {
      listWorkApprovals: vi.fn(async () => ({ ok: true as const, items: [item], total: 1, projects: [{ ...PROJECT, projectName: "check\u202eout", isDefault: false }] })) as unknown as AveApi["listWorkApprovals"],
    });
    render(withApprovalSurface(<HomeWorkApprovals api={api} project={PROJECT} allProjects actions={workApprovalActions(api, { afterAccept: async () => {}, runItem: vi.fn(), openRoutine: vi.fn() })} onOpenApproval={vi.fn()} />));
    const group = await screen.findByTestId("work-approvals-group");
    expect(group.textContent).toContain("check\u27e8U+202E\u27e9out");
    expect(group.textContent).not.toContain("\u202e");
  });

  it("opens the all-projects home's stack in its all-projects mode", async () => {
    const { api } = stubApi([proposal()], {
      listWorkApprovals: vi.fn(async () => ({ ok: true as const, items: [proposal()], total: 1, projects: [{ ...PROJECT, isDefault: true }] })) as unknown as AveApi["listWorkApprovals"],
    });
    render(withApprovalSurface(<HomeWorkApprovals api={api} project={PROJECT} allProjects actions={workApprovalActions(api, { afterAccept: async () => {}, runItem: vi.fn(), openRoutine: vi.fn() })} onOpenApproval={vi.fn()} />));
    await waitFor(() => expect(screen.getByTestId("work-approvals-scope").textContent).toBe("업무 승인 · 전체 프로젝트 1"));
  });
});
