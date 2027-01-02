import { GIT_LFS_SCAN_WARNING, STAGE_TOOL_CALLS_REFUSED } from "../../../../shared/workflow-template-types.js";
import { useState } from "react";
// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../../../__tests__/support/process-platform.js";
import { approvalRequest, approvalSurfaceStub, withApprovalSurface } from "../../../../../test/renderer/helpers.js";
import { setLocale, t } from "../../../../i18n/runtime.js";
import { loadLocaleMessages, messages } from "../../../../i18n/messages/index.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import type { RunProgressEventPayload, WorkItemResolved } from "../../../../shared/work-board-types.js";
import type { TemplateVersion, WorkflowTemplate, WorkflowTemplateDraftInput } from "../../../../shared/workflow-template-types.js";
import { WorkBoardPanel } from "../WorkBoardPanel.js";
import { DECISION_PLATE } from "../chat-surface.js";
import { WorkflowDecisionCard } from "../work-board/WorkflowDecisionCard.js";
import { WorkflowStageEvidence } from "../work-board/WorkflowRunEvidence.js";
import type { ApprovalRequest, AveApi } from "../../types.js";

const at = "2026-11-26T05:00:00.000Z";
const graphHash = "a".repeat(64);
const template: WorkflowTemplate = {
  id: "daily", name: "Daily report", scope: { kind: "all" }, currentVersion: 2, createdAt: at, updatedAt: at,
};
const draft: WorkflowTemplateDraftInput = {
  name: template.name, scope: template.scope,
  stages: [
    { id: "gather", name: "Gather sources", goal: "Read reports", inputs: [], toolScope: "read", allowSubAgents: false, gate: { type: "auto", pass: { kind: "stage_ok" } } },
    { id: "summarize", name: "Summarize", goal: "Summarize the sources", inputs: ["gather"], toolScope: "read", allowSubAgents: false, gate: { type: "auto", pass: { kind: "model_verdict" } } },
  ],
  edges: [{ from: "gather", to: "summarize" }],
};
const pin = { templateId: template.id, version: 2, graphHash };
const version: TemplateVersion = {
  stages: draft.stages, edges: draft.edges, ...pin, confirmedAt: at, confirmation: { ...pin, who: "user", at, origin: "local-desktop" },
};
const older = { ...version, version: 1, stages: draft.stages.slice(0, 1), edges: [] };
const item: WorkItemResolved = {
  id: 8, title: "Wednesday report", templateId: template.id, status: "in_progress", status_resolved: "in_progress",
  priority: "medium", created_at: at, updated_at: at, runId: "run-a", runStatus: "executing", templateRunState: "awaiting_review",
};

const project = { projectRoot: "/workspace/report", projectName: "Report workspace" };

function SwitchableBoard({ api, projects, onOpened, initiallyAll, opened }: {
  api: AveApi; projects: readonly typeof project[]; onOpened: (root: string) => void; initiallyAll: boolean; opened: { all: boolean };
}) {
  const [current, setCurrent] = useState(project);
  const [all, setAll] = useState(initiallyAll);
  return <WorkBoardPanel api={api} project={current} allProjects={all} projects={projects} onOpenProject={root => {
    const next = projects.find(entry => entry.projectRoot === root);
    if (!next) return false;
    onOpened(root);
    opened.all = false;
    setAll(false);
    setCurrent(next);
    return true;
  }} />;
}

function mount(items: WorkItemResolved[] = [], templates: WorkflowTemplate[] = [template], queue: ApprovalRequest[] = [], projects = [project], initiallyAll = false) {
  const opened = { all: initiallyAll };
  let progress: (event: RunProgressEventPayload) => void = () => {};
  let finished: Parameters<AveApi["onWorkBoardRunFinished"]>[0] = () => {};
  const api = {
    listWorkBoard: vi.fn(async (_filter?: { projectRoot?: string }) => ({ status: "ok", items })),
    getWorkBoardRunTranscript: vi.fn(async () => ({ events: [] })),
    getSettings: vi.fn(async () => ({ workBoard: { toolApprovalSurface: "chat" } })),
    getWorkBoardItem: vi.fn(async () => ({ status: "found", item: { ...(items[0] ?? item), ...project } })),
    listAgentProfiles: vi.fn(async () => ({ agents: [] })),
    listWorkflowTemplates: vi.fn(async () => ({ ok: true, value: templates })),
    getWorkflowTemplate: vi.fn(async () => ({ ok: true, value: { template, versions: [older, version] } })),
    onWorkflowTemplatesChanged: () => () => {},
    draftWorkflowTemplate: vi.fn(async (_id: string, input: WorkflowTemplateDraftInput) => ({
      ok: true, value: { template, versions: [older, version], draft: { ...input, graphHash, revision: "draft-a", updatedAt: at } },
    })),
    confirmWorkflowTemplate: vi.fn<AveApi["confirmWorkflowTemplate"]>(async () => ({
      ok: true, value: { version: { ...version, version: 3 }, unattended: { ok: true } },
    })),
    addWorkBoardItem: vi.fn(async (_input: unknown, _launch?: unknown) => ({ status: "created", itemId: 8, item: { ...item, ...project } })),
    completeWorkBoardItem: vi.fn(async () => ({ status: "completed", itemId: 8, item: { ...item, status: "completed" } })),
    runWorkBoardItem: vi.fn(async () => ({ status: "completed" })),
    decideWorkStage: vi.fn(async () => ({ ok: true, status: "approved" })),
    decideWorkJoin: vi.fn(async () => ({ ok: true })),
    openWorkBoardJoin: vi.fn(async () => ({ ok: true })),
    retryWorkStage: vi.fn(async () => ({ ok: true })),
    onWorkBoardItemChanged: () => () => {},
    onWorkBoardRunFinished: (callback: typeof finished) => { finished = callback; return () => {}; },
    onWorkBoardRunProgress: (callback: typeof progress) => { progress = callback; return () => {}; },
  };
  const surface = { ...approvalSurfaceStub(), queue };
  const openProject = vi.fn();
  const board = <SwitchableBoard api={api as unknown as AveApi} projects={projects} onOpened={openProject} initiallyAll={initiallyAll} opened={opened} />;
  const view = render(withApprovalSurface(board, surface));
  const setQueue = (queue: ApprovalRequest[]) => view.rerender(withApprovalSurface(board, { ...surface, queue }));
  return { api, surface, setQueue, openProject, opened, finish: (event: Parameters<typeof finished>[0]) => act(() => finished(event)), emit: (event: RunProgressEventPayload) => act(() => progress(event)) };
}

async function templates() {
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.library") }));
  return within(await screen.findByRole("dialog", { name: t("workflowTemplates.library") }));
}

afterEach(() => { cleanup(); setLocale("en"); });

it("opens the empty template library by keyboard and returns focus on Escape", async () => {
  mount([], []);
  const user = userEvent.setup();
  const button = screen.getByRole("button", { name: t("workflowTemplates.library") });
  button.focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByText(t("workflowTemplates.empty"))).toBeVisible();
  expect(screen.getByRole("button", { name: t("workflowTemplates.newTemplate") })).toHaveFocus();
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(button).toHaveFocus());
});

it("confirms an edited graph at its saved revision and starts the marked current version attended", async () => {
  const { api } = mount();
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  const history = await library.findByLabelText(t("workflowTemplates.versions"));
  fireEvent.change(history, { target: { value: "1" } });
  expect(library.queryByText("Summarize")).toBeNull();
  fireEvent.change(history, { target: { value: "2" } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.editVersion") }));
  expect(library.getByLabelText(t("workflowTemplates.templateName"))).toHaveFocus();
  for (const key of ["workflowTemplates.scope", "workflowTemplates.toolScope", "workflowTemplates.gate"]) {
    expect(library.getByRole("combobox", { name: t(key) })).toHaveAttribute("data-size", "form");
  }
  fireEvent.click(library.getByRole("button", { name: /Summarize/ }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.gate")), { target: { value: "human" } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.reviewVersion") }));
  expect(await library.findByRole("heading", { name: t("workflowTemplates.graphChanges", { version: 2 }) })).toBeVisible();
  expect(library.getByText(t("workflowTemplates.stageEdited", { stage: "Summarize" }))).toBeVisible();
  expect(library.queryByText(t("workflowTemplates.stageEdited", { stage: "Gather sources" }))).toBeNull();
  expect(screen.getByRole("dialog", { name: t("workflowTemplates.library") })).not.toHaveTextContent(graphHash);
  expect(api.draftWorkflowTemplate).toHaveBeenCalledWith(template.id, expect.objectContaining({
    basedOn: 2,
    stages: expect.arrayContaining([expect.objectContaining({ id: "summarize", gate: { type: "human" } })]),
  }));
  expect(api.confirmWorkflowTemplate).not.toHaveBeenCalled();
  const updated = { ...version, version: 3 };
  api.getWorkflowTemplate.mockResolvedValue({ ok: true, value: { template: { ...template, currentVersion: 3 }, versions: [older, version, updated] } });
  api.confirmWorkflowTemplate.mockResolvedValue({
    ok: true, value: { version: updated, unattended: { ok: false, code: "outward-effect-tool", tool: {
      stageId: "summarize", collection: "mcpGenerationTools", name: "report_delivery",
    } } },
  });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.confirmVersion", { version: 3 }) }));
  expect(api.confirmWorkflowTemplate).toHaveBeenCalledExactlyOnceWith(template.id, { expectedGraphHash: graphHash, expectedDraftRevision: "draft-a" });
  expect(await library.findByText(t("workflowTemplates.unattendedMark", {
    tool: "report_delivery", reason: t("reasonCodes.outward-effect-tool"),
  }))).toBeVisible();
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: "Wednesday report" } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  await vi.waitFor(() => expect(api.addWorkBoardItem).toHaveBeenCalledExactlyOnceWith(
    { templateId: template.id, title: "Wednesday report", ...project }, { ...pin, version: 3, projectRoot: project.projectRoot },
  ));
});

it("creates and launches a board item in one request with the displayed template pin", async () => {
  const { api } = mount();
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: "Wednesday report" } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  await vi.waitFor(() => expect(api.addWorkBoardItem).toHaveBeenCalledExactlyOnceWith(
    { templateId: template.id, title: "Wednesday report", ...project }, { ...pin, projectRoot: project.projectRoot },
  ));
  expect(api.runWorkBoardItem).not.toHaveBeenCalled();
  const run = within(await screen.findByRole("dialog", { name: "Wednesday report" }));
  expect(run.getByText(t("workflowTemplates.requestedVersion", { version: 2 }))).toBeVisible();
  expect(run.getByRole("list", { name: t("workflowTemplates.stageGraph") })).toHaveTextContent("Gather sources");
});

it("lists, offers and launches a project template whose stored root the board spells another way", async () => {
  // The host keeps a project in its registry spelling; the board's project list may spell the same folder otherwise.
  const registry = `${project.projectRoot}/`;
  const scoped = { ...template, scope: { kind: "project" as const, projectRoot: registry } };
  const { api } = mount([], [scoped]);
  api.getWorkflowTemplate.mockResolvedValue({ ok: true, value: { template: scoped, versions: [older, version] } });
  api.addWorkBoardItem.mockResolvedValue({ status: "created", itemId: 8, item: { ...item, ...project, projectRoot: registry } });
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  expect(library.getByLabelText(t("workflowTemplates.scope"))).toHaveValue(project.projectRoot);
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: "Wednesday report" } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  await screen.findByRole("dialog", { name: "Wednesday report" });
  expect(screen.queryByText(t("workflowTemplates.runFailed"))).toBeNull();
});

it("keeps templates for a distinct POSIX project out of the selected project's library", async () => {
  const host = process.platform;
  setProcessPlatform("linux");
  try {
    const other = { ...template, scope: { kind: "project" as const, projectRoot: "/workspace\\Report" } };
    const { api } = mount([], [other]);
    const library = await templates();
    await vi.waitFor(() => expect(api.listWorkflowTemplates).toHaveBeenCalled());
    expect(library.queryByRole("button", { name: template.name })).toBeNull();
  } finally {
    setProcessPlatform(host);
  }
});

it("says why the host refused to add the launched item", async () => {
  const { api } = mount();
  api.addWorkBoardItem.mockResolvedValue({ status: "invalid", reason: "invalid-input" } as never);
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: "Wednesday report" } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  expect(await library.findByRole("alert")).toHaveTextContent(t("workflowTemplates.addFailedWithReason", { reason: t("reasonCodes.invalid-input") }));
});

it("asks to open the target project before attaching a cross-project launch", async () => {
  const target = { projectRoot: "/workspace/other", projectName: "Other workspace" };
  const { api, openProject } = mount([], [template], [], [project, target]);
  api.addWorkBoardItem.mockResolvedValue({ status: "created", itemId: 8, item: { ...item, ...target } });
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: item.title } });
  fireEvent.change(library.getByLabelText(t("workflowTemplates.scope")), { target: { value: target.projectRoot } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  const open = await screen.findByRole("button", { name: t("workflowTemplates.openInProject", { project: target.projectName }) });
  expect(screen.queryByRole("dialog", { name: item.title })).toBeNull();
  expect(openProject).not.toHaveBeenCalled();
  expect(api.getWorkBoardItem).not.toHaveBeenCalled();
  fireEvent.click(open);
  expect(openProject).toHaveBeenCalledExactlyOnceWith(target.projectRoot);
  await screen.findByRole("dialog", { name: item.title });
  await vi.waitFor(() => expect(api.listWorkBoard).toHaveBeenLastCalledWith(expect.objectContaining({ projectRoot: target.projectRoot })));
});

it("shows parked work and labels only the model decisions reported by the live host", async () => {
  const { api, emit } = mount([item]);
  await screen.findByText(item.title);
  emit({ itemId: item.id, stageId: "gather", attempt: 1, phase: "executing", runSessionId: "gather-session", at });
  emit({ itemId: item.id, stageId: "gather", attempt: 1, phase: "stage_passed", at });
  emit({ itemId: item.id, stageId: "summarize", attempt: 1, phase: "stage_gate", judgedBy: "model", at });
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = await screen.findByRole("dialog", { name: item.title });
  expect(within(view).getByText(t("workflowTemplates.parked"))).toBeVisible();
  expect(within(view).getByText(t("workflowTemplates.modelGate"))).toBeVisible();
  expect(within(view).getByText(t("workflowTemplates.stageSession", { session: "gather-session" }))).toBeVisible();
  expect(within(view).getByText(t("workflowTemplates.stagePassed"))).toBeVisible();
  expect(within(view).getByText(t("workflowTemplates.noPendingDecision"))).toBeVisible();
  expect(api.decideWorkStage).not.toHaveBeenCalled();
});

it("retries only the failed stage observed for the displayed run", async () => {
  const { api, emit } = mount([{
    ...item, templateRunState: "running", runHistory: [{ runId: "run-a", startedAt: at, status: "executing" }],
  }]);
  await screen.findByText(item.title);
  const failed: RunProgressEventPayload = { itemId: item.id, stageId: "summarize", attempt: 1, phase: "stage_failed", at };
  emit({ ...failed, at: "2026-11-26T04:00:00.000Z" });
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  expect(screen.queryByRole("button", { name: t("workflowTemplates.retryStage") })).toBeNull();
  emit(failed);
  const retry = screen.getByRole("button", { name: t("workflowTemplates.retryStage") });
  fireEvent.click(retry);
  expect(api.retryWorkStage).toHaveBeenCalledExactlyOnceWith(item.id, { runId: "run-a", stageId: "summarize", attempt: 1 });
  await vi.waitFor(() => expect(retry).toBeDisabled());
  emit({ ...failed, attempt: 2, phase: "executing", runSessionId: "second-attempt" });
  expect(screen.queryByRole("button", { name: t("workflowTemplates.retryStage") })).toBeNull();
});

it("shows the host's completed output and marks the item complete only on user action", async () => {
  const revision = "d".repeat(64);
  const output = "The source digest is ready.";
  const { api } = mount([{ ...item, templateRunState: undefined, runStatus: "completed", output, mutationRevision: revision }]);
  await screen.findByText(item.title);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const run = within(screen.getByRole("dialog", { name: item.title }));
  expect(run.getByText(output)).toBeVisible();
  expect(api.completeWorkBoardItem).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(run.getByRole("button", { name: t("workBoard.completeButton") })); });
  expect(api.completeWorkBoardItem).toHaveBeenCalledExactlyOnceWith(item.id, revision);
});

it("shows separate stage approval lanes in the run view and answers through the shared approval surface", async () => {
  const queue = [
    { stageId: "gather", stageName: "Gather", sessionId: "gather-session" },
    { stageId: "summarize", stageName: "Summarize", sessionId: "summary-session" },
  ].map(({ stageId, stageName, sessionId }) => approvalRequest({
    id: stageId, sessionId, toolName: "read_file", runStage: { stageId, stageName, runAllowOffered: false },
  }) as unknown as ApprovalRequest);
  const { emit, surface } = mount([item], [template], queue);
  await screen.findByText(item.title);
  for (const { runStage, sessionId } of queue) {
    emit({ itemId: item.id, stageId: runStage?.stageId, attempt: 1, phase: "executing", runSessionId: sessionId, at });
  }
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const dialog = within(screen.getByRole("dialog", { name: item.title }));
  const lanes = dialog.getAllByTestId("work-board-approval-lane");
  expect(lanes.map(lane => lane.dataset.stageId)).toEqual(["gather", "summarize"]);
  fireEvent.click(within(lanes[1]).getByTestId(TEST_IDS.approveButton));
  expect(vi.mocked(surface.decide).mock.calls.map(call => call[0])).toEqual(["summarize"]);
});

it("reviews the result and conflict shown on the desktop before sending their exact bindings", async () => {
  const stage = { runId: "run-a", stageId: "summarize", attempt: 2, resultHash: "c".repeat(64) };
  const join = { runId: "run-a", joinId: "step-1", generation: 1, conflictHash: "e".repeat(64) };
  const row = {
    ...item, runPin: pin, pendingWorkflowDecisions: [
      { kind: "stage-gate", binding: stage, result: "Review this exact result", arrivedAt: at },
      { kind: "join-conflict", binding: join, canOpenFolder: true, evidence: { reason: "merge-conflict", files: [{ path: "shared.md", stageIds: ["gather", "summarize"] }] }, arrivedAt: null },
    ],
  } as WorkItemResolved;
  const { api } = mount([row]);
  await screen.findByText(item.title);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = within(await screen.findByRole("dialog", { name: item.title }));
  expect(await view.findByText("Review this exact result")).toBeVisible();
  expect(view.getByText(/shared\.md/)).toBeVisible();
  expect(api.decideWorkStage).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: t("workflowTemplates.approveStage") }));
  expect(api.decideWorkStage).toHaveBeenCalledExactlyOnceWith(item.id, { ...stage, decision: "approve" });
  expect(view.getByText(t("workflowTemplates.joinResolveHint"))).toBeVisible();
  fireEvent.click(view.getByRole("button", { name: t("workflowTemplates.openJoinFolder") }));
  expect(api.openWorkBoardJoin).toHaveBeenCalledExactlyOnceWith(item.id, join);
  const retry = view.getByRole("button", { name: t("workflowTemplates.retryJoin") });
  await vi.waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  expect(api.decideWorkJoin).toHaveBeenCalledExactlyOnceWith(item.id, { ...join, decision: "retry_merge" });
});

it("reopens a pinned graph with recorded handoffs, verdict, activity, and breaker state", async () => {
  const row = {
    ...item, runPin: pin, workflowRun: {
      runId: "run-a", startedAt: at, pin, stages: [{
        stageId: "summarize", attempt: 1, status: "running", childSessionId: "summary-session",
        receivedInputs: [{ stageId: "gather", text: "Actual source handoff", truncated: false }],
        gate: { type: "auto", passed: true, evidence: "Evidence recorded by the model", judgedBy: "model", evaluatedAt: at },
        activity: { turns: [{ turn: 1, text: "A recorded turn" }], tools: [{ toolUseId: "tool", name: "read_file", label: "sources.md", kind: "read", status: "done", turn: 1 }] },
        breaker: { open: true, consecutive: 3, total: 3 },
      }], joins: [], decisions: [],
    },
  } as WorkItemResolved;
  const { api } = mount([row]);
  api.getWorkBoardItem.mockResolvedValue({ status: "found", item: { ...row, ...project } });
  await screen.findByText(item.title);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = within(await screen.findByRole("dialog", { name: item.title }));
  expect(await view.findByText(t("workflowTemplates.pinnedVersion", { version: 2 }))).toBeVisible();
  await userEvent.click(view.getByRole("button", { name: /Summarize/ }));
  fireEvent.click(view.getByText("Gather sources", { selector: "summary" }));
  for (const text of ["Actual source handoff", "Evidence recorded by the model", "A recorded turn", /sources\.md/]) {
    expect(view.getByText(text)).toBeVisible();
  }
  expect(view.getByText(t("workflowTemplates.breakerOpen", { consecutive: 3, total: 3 }))).toBeVisible();
});

it("lists only the runs pinned to the selected immutable version", async () => {
  const row = { ...item, workflowRunPins: [{ runId: "run-a", pin, startedAt: at }] } as WorkItemResolved;
  const { api } = mount([row]);
  api.listWorkBoard.mockImplementation(async (filter?: { projectRoot?: string }) => ({ status: "ok", items: filter?.projectRoot === project.projectRoot ? [row] : [] }));
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  expect(await library.findByRole("list", { name: t("workflowTemplates.pinnedRuns") })).toHaveTextContent(item.title);
  fireEvent.change(library.getByLabelText(t("workflowTemplates.versions")), { target: { value: "1" } });
  expect(library.getByRole("list", { name: t("workflowTemplates.pinnedRuns") })).not.toHaveTextContent(item.title);
});

it("previews three first-visit examples without reading or saving template records", async () => {
  const { api } = mount([], []);
  const library = await templates();
  expect(await library.findByRole("button", { name: t("workflowTemplates.examples.builtin") })).toBeVisible();
  expect(library.getByRole("button", { name: t("workflowTemplates.examples.feature") })).toBeVisible();
  expect(library.getByRole("button", { name: t("workflowTemplates.examples.bugfix") })).toBeVisible();
  expect(library.getByText(t("workflowTemplates.exampleStage.backend"))).toBeVisible();
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.examples.bugfix") }));
  expect(library.getByText(t("workflowTemplates.exampleStage.reproduce"))).toBeVisible();
  expect(library.getByText(t("workflowTemplates.exampleStage.verify"))).toBeVisible();
  expect(api.getWorkflowTemplate).not.toHaveBeenCalled();
  expect(api.draftWorkflowTemplate).not.toHaveBeenCalled();
  expect(api.runWorkBoardItem).not.toHaveBeenCalled();
});

it("moves focus to the run heading when the keyboard decision removes its card", async () => {
  const binding = { runId: "run-a", stageId: "summarize", attempt: 1, resultHash: graphHash };
  const row: WorkItemResolved = { ...item, runPin: pin, pendingWorkflowDecisions: [
    { kind: "stage-gate", binding, result: "A result awaiting review", arrivedAt: at },
  ] };
  const { api } = mount([row]);
  api.decideWorkStage.mockImplementation(async () => {
    api.getWorkBoardItem.mockResolvedValue({ status: "found", item: { ...row, ...project, pendingWorkflowDecisions: [] } });
    return { ok: true, status: "approved" };
  });
  fireEvent.click(await screen.findByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = within(await screen.findByRole("dialog", { name: item.title }));
  const approve = await view.findByRole("button", { name: t("workflowTemplates.approveStage") });
  approve.focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(approve).not.toBeInTheDocument());
  expect(view.getByRole("heading", { name: item.title })).toHaveFocus();
});

it("shows and answers the requested-output approval while the gate call is pending", async () => {
  const binding = { runId: "run-a", stageId: "summarize", attempt: 1, resultHash: graphHash, outputHash: "b".repeat(64) };
  const payload = JSON.stringify({ kind: "send-message", owner: "plugin", ownerId: "delivery", toolName: "send", args: { recipient: "Review team", text: "Exact body" } }, null, 2);
  const row: WorkItemResolved = { ...item, runPin: pin, pendingWorkflowDecisions: [
    { kind: "stage-gate", binding, result: "Ready", outputs: [{ id: "send", summary: "Notify", payload }], arrivedAt: at },
  ] };
  const { api, surface, setQueue } = mount([row]);
  let finishGate!: () => void;
  api.decideWorkStage.mockImplementation(() => new Promise(resolve => {
    finishGate = () => resolve({ ok: true, status: "approved" });
  }));
  fireEvent.click(await screen.findByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = within(await screen.findByRole("dialog", { name: item.title }));
  expect(await view.findByText(payload, { normalizer: value => value })).toBeInTheDocument();
  expect(view.getByText(t("workflowTemplates.outputPathsAsArguments"))).toBeInTheDocument();
  const approve = view.getByRole("button", { name: t("workflowTemplates.approveStage") });
  approve.focus();
  await userEvent.keyboard("{Enter}");
  expect(api.decideWorkStage).toHaveBeenCalledExactlyOnceWith(item.id, { ...binding, decision: "approve" });
  const output: ApprovalRequest = {
    ...approvalRequest(), id: "output-tool", category: "tool", createdAt: Date.now(), reason: "Send the requested output", sessionId: `workflow-output:${item.id}:${binding.runId}:invocation`, toolName: "send",
    args: {}, requireExplicit: true, allowedChoices: ["allow-once", "deny-once"],
  };
  vi.mocked(surface.decide).mockImplementationOnce(async () => { finishGate(); });
  setQueue([{ ...output, id: "old-output", sessionId: `workflow-output:${item.id}:old-run:invocation` }, output]);
  expect(approve).toBeDisabled();
  const answer = await view.findByTestId(TEST_IDS.approveButton);
  expect(answer).toBeEnabled();
  await act(async () => { fireEvent.click(answer); });
  expect(vi.mocked(surface.decide).mock.calls.map(call => call[0])).toEqual(["output-tool"]);
  expect(screen.getByRole("dialog", { name: item.title })).toBeVisible();
});

it("puts the card on the decision plate and shows the tool approval chip while the current run's output waits (the pendingOutputItemIds arm)", async () => {
  const { setQueue } = mount([{ ...item, runPin: pin, templateRunState: "running" }]);
  const chip = await screen.findByTestId("work-board-live-chip");
  const output = approvalRequest({ toolName: "send", sessionId: `workflow-output:${item.id}:${item.runId}:invocation` }) as unknown as ApprovalRequest;
  setQueue([{ ...output, sessionId: `workflow-output:${item.id}:old-run:invocation` }]);
  expect(chip).toHaveAttribute("data-state", "executing");
  const card = screen.getByTestId("work-board-card");
  expect(card).not.toHaveClass(DECISION_PLATE);
  setQueue([output]);
  expect(chip).toHaveAttribute("data-state", "tool-approval");
  expect(chip).toHaveTextContent(t("workBoard.liveChipToolApproval"));
  // The pendingOutputItemIds arm of the needs-you predicate, with no tool approval mapped to the item: the card itself is the
  // decision plate while the output waits, and an older run's output does not count.
  expect(card).toHaveClass(DECISION_PLATE);
  expect(card).toHaveAttribute("data-signal", "approval");
  setQueue([]);
  expect(chip).toHaveAttribute("data-state", "executing");
  expect(card).not.toHaveClass(DECISION_PLATE);
});

it("an extension-start consent raised by the current run's output leaves the card running: no turn waits on it", async () => {
  const { setQueue } = mount([{ ...item, runPin: pin, templateRunState: "running" }]);
  const chip = await screen.findByTestId("work-board-live-chip");
  const output = approvalRequest({ toolName: "send", sessionId: `workflow-output:${item.id}:${item.runId}:invocation` }) as unknown as ApprovalRequest;
  setQueue([{ ...output, kind: "extension-start" } as ApprovalRequest]);
  expect(chip).toHaveAttribute("data-state", "executing");
  expect(screen.getByTestId("work-board-card")).not.toHaveClass(DECISION_PLATE);
  setQueue([output]);
  expect(chip).toHaveAttribute("data-state", "tool-approval");
});

it("the gate card of a push to an https remote shows the help text, and the card of a push to an ssh remote does not", () => {
  const binding = { runId: "run-a", stageId: "summarize", attempt: 1, resultHash: graphHash, outputHash: "b".repeat(64) };
  const card = (url: string) => <WorkflowDecisionCard itemId={item.id} onChanged={vi.fn()}
    api={{ decideWorkStage: vi.fn(), decideWorkJoin: vi.fn(), openWorkBoardJoin: vi.fn() }}
    review={{ kind: "stage-gate", binding, result: "Ready", arrivedAt: at, outputs: [{
      id: "push", summary: "Publish", payload: JSON.stringify({ args: { url } }), pushRunBranch: true, httpsAccountsHelp: url.startsWith("https:"),
    }] }} />;
  const view = render(card("https://example.test/repo"));
  expect(view.getByText(t("workflowTemplates.pushRunBranchAsRequested"))).toBeVisible();
  expect(view.getByText(t("workflowTemplates.pushHttpsAccountsHelp"))).toBeVisible();
  view.rerender(card("ssh://git@example.test/repo"));
  expect(view.queryByText(t("workflowTemplates.pushHttpsAccountsHelp"))).toBeNull();
});

it.each(["en", "ko"] as const)("renders the saved stage refusal reason in %s", async locale => {
  await loadLocaleMessages(locale);
  setLocale(locale);
  render(<WorkflowStageEvidence stageName={id => id}
    stage={{ stageId: "summarize", attempt: 1, status: "failed", failure: "error", failureReason: STAGE_TOOL_CALLS_REFUSED }} />);
  expect(screen.getByText(t(STAGE_TOOL_CALLS_REFUSED))).toBeVisible();
});

it.each(["en", "ko"] as const)("renders an LFS scan warning on a successful stage in %s", async locale => {
  await loadLocaleMessages(locale);
  setLocale(locale);
  render(<WorkflowStageEvidence stageName={id => id}
    stage={{ stageId: "summarize", attempt: 1, status: "passed", gitLfsScanWarning: GIT_LFS_SCAN_WARNING }} />);
  expect(screen.getByText(t(GIT_LFS_SCAN_WARNING))).toBeVisible();
});

it.each(["en", "ko"] as const)("renders the isolation refusal and PATH folders in %s", async locale => {
  await loadLocaleMessages(locale);
  setLocale(locale);
  render(<WorkflowStageEvidence stageName={id => id} stage={{
    stageId: "summarize", attempt: 1, status: "failed",
    blocked: { code: "isolation-unproven", reason: "boundary-unverified", at: "2026-11-28T00:00:00.000Z" },
    toolchainReadRoots: ["~/tools/bin"],
  }} />);
  expect(screen.getByText(t("workflowTemplates.stageBlock.boundary-unverified"))).toBeVisible();
  expect(screen.getByText(t("workflowTemplates.toolchainReadRoots"))).toBeVisible();
  expect(screen.getByText("~/tools/bin")).toBeVisible();
});

const SEED_FAILURE_CODES = ["unsafe-pattern", "unsafe-path", "selection-failed", "ignore-changed", "not-ignored-in-run", "materialization-failed", "cleanup-failed"] as const;

it("renders every stage workspace seed failure, including a path the run does not ignore, in Korean from its code, kind and path", async () => {
  await loadLocaleMessages("ko");
  setLocale("ko");
  const view = render(<WorkflowStageEvidence stageName={id => id} stage={{
    stageId: "gather", attempt: 1, status: "passed",
    seedAttempts: [{ attempt: 1, failures: [
      ...SEED_FAILURE_CODES.map((code, index) => ({
        code, kind: index % 2 === 0 ? "copy" as const : "link" as const, path: index === 2 ? null : `seed-${code}`,
      })),
      { code: "seed-location-output-omitted", kind: "output", path: "reports/deliverable.md" },
    ] }],
  }} />);
  const section = within(view.getByTestId("workflow-stage-seed-warnings"));
  expect(section.getByText(t("workflowTemplates.seedWarnings"))).toBeVisible();
  expect(t("workflowTemplates.seedWarnings")).toBe(messages.ko?.["workflowTemplates.seedWarnings"]);
  for (const key of ["workflowTemplates.seedKind.copy", "workflowTemplates.seedKind.link", ...SEED_FAILURE_CODES.map(code => `workflowTemplates.seedFailure.${code}`), "workflowTemplates.seedFailure.seed-location-output-omitted"]) {
    expect(messages.en[key], key).toBeTruthy();
    expect(messages.ko?.[key], key).toBeTruthy();
  }
  const rows = section.getAllByRole("listitem").filter(row => row.querySelector("ul") === null);
  expect(rows).toHaveLength(SEED_FAILURE_CODES.length + 1);
  expect(rows.at(-1)).toHaveTextContent("reports/deliverable.md");
  expect(rows.at(-1)).toHaveTextContent(t("workflowTemplates.seedFailure.seed-location-output-omitted"));
  SEED_FAILURE_CODES.forEach((code, index) => {
    expect(rows[index]).toHaveTextContent(t(`workflowTemplates.seedFailure.${code}`));
    expect(rows[index]).toHaveTextContent(t(index % 2 === 0 ? "workflowTemplates.seedKind.copy" : "workflowTemplates.seedKind.link"));
    if (index !== 2) expect(rows[index]).toHaveTextContent(`seed-${code}`);
  });
  expect(section.getByText(t("workflowTemplates.attempt", { attempt: 1 }), { exact: false })).toBeVisible();
  expect(view.container).not.toHaveTextContent(/Could not|into the stage workspace/u);
});

it("keeps each stage's seed warning on Run Details after the run completes", async () => {
  const seeded = (stageId: string, attempts: { attempt: number; path: string }[]) => ({
    stageId, attempt: attempts.at(-1)?.attempt ?? 1, status: "passed", startedAt: at, endedAt: at,
    seedAttempts: attempts.map(({ attempt, path }) => ({ attempt, failures: [{ code: "materialization-failed", kind: "copy", path }] })),
  });
  const row = {
    ...item, templateRunState: undefined, runStatus: "completed", runPin: pin, workflowRun: {
      runId: "run-a", startedAt: at, pin, joins: [], decisions: [], stages: [
        seeded("gather", [{ attempt: 1, path: "gather.local" }]),
        seeded("summarize", [{ attempt: 1, path: "summary-first.local" }, { attempt: 2, path: "summary-second.local" }]),
      ],
    },
  } as WorkItemResolved;
  const { api } = mount([row]);
  api.getWorkBoardItem.mockResolvedValue({ status: "found", item: { ...row, ...project } });
  await screen.findByText(item.title);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = within(await screen.findByRole("dialog", { name: item.title }));
  await userEvent.click(await view.findByRole("button", { name: /Gather sources/ }));
  const gather = within(view.getByTestId("workflow-stage-seed-warnings"));
  expect(gather.getByText("gather.local")).toBeVisible();
  expect(gather.getAllByText(t("workflowTemplates.seedFailure.materialization-failed"), { exact: false })).toHaveLength(1);
  expect(view.queryByText(/summary-/u)).toBeNull();
  await userEvent.click(view.getByRole("button", { name: /Summarize/ }));
  const summarize = within(view.getByTestId("workflow-stage-seed-warnings"));
  expect(summarize.getByText("summary-first.local")).toBeVisible();
  expect(summarize.getByText("summary-second.local")).toBeVisible();
  expect(summarize.getByText(t("workflowTemplates.attempt", { attempt: 2 }), { exact: false })).toBeVisible();
  expect(view.queryByText("gather.local")).toBeNull();
});

it("shows a live seed warning on the card while the run is in flight and leaves it to Run Details once the run settles", async () => {
  const { emit, finish } = mount([{ ...item, templateRunState: "running", runPin: pin, runHistory: [{ runId: "run-a", startedAt: at, status: "executing" }] }]);
  await screen.findByText(item.title);
  emit({ itemId: item.id, phase: "executing", stageId: "gather", attempt: 1, at, reasonCode: "workspace-seed-warning",
    seedFailures: [{ code: "ignore-changed", kind: "copy", path: "gather.local" }], message: "Could not copy." });
  emit({ itemId: item.id, phase: "executing", stageId: "summarize", attempt: 1, at, reasonCode: "workspace-seed-warning",
    seedFailures: [{ code: "materialization-failed", kind: "link", path: "node_modules/" }], message: "Could not link." });
  expect(await screen.findByTestId("work-board-run-seed-warning")).toHaveTextContent(t("workBoard.seedWarningNotice"));
  expect(screen.queryByText(/Could not (copy|link)/u)).toBeNull();
  finish({ itemId: item.id, status: "completed", at });
  expect(screen.queryByTestId("work-board-run-seed-warning")).toBeNull();
});

it("the authentication failure shows the https accounts help text", () => {
  const detail = JSON.stringify({ exit: { code: "push-authentication", message: "Authentication failed" } });
  const view = render(<WorkflowStageEvidence stageName={id => id}
    stage={{ stageId: "summarize", attempt: 1, status: "passed", outputExecutions: [{ id: "push", status: "failed", detail }] }} />);
  expect(view.getByText(t("workflowTemplates.pushHttpsAccountsHelp"))).toBeVisible();
  expect(view.getByText("Authentication failed")).toBeVisible();
});

it("presents enabled controls for a reissued join conflict of the same files", async () => {
  const first = { runId: "run-a", joinId: "step-1", generation: 1, conflictHash: graphHash };
  const next = { ...first, generation: 2, conflictHash: "e".repeat(64) };
  const pending: Extract<import("../../../../shared/workflow-run-view.js").PendingWorkflowDecision, { kind: "join-conflict" }> = { kind: "join-conflict", binding: first, arrivedAt: null,
    evidence: { reason: "same-path", files: [{ path: "report.md", stageIds: ["gather", "summarize"] }] } };
  const row: WorkItemResolved = { ...item, runPin: pin, pendingWorkflowDecisions: [pending] };
  const { api } = mount([row]);
  api.decideWorkJoin.mockImplementation(async () => {
    api.getWorkBoardItem.mockResolvedValue({ status: "found", item: { ...row, ...project, pendingWorkflowDecisions: [
      { ...pending, binding: next },
    ] } });
    return { ok: true };
  });
  fireEvent.click(await screen.findByRole("button", { name: t("workflowTemplates.openRun") }));
  const view = within(await screen.findByRole("dialog", { name: item.title }));
  const retry = await view.findByRole("button", { name: t("workflowTemplates.retryJoin") });
  // Two files under one path are no git merge.
  expect(view.queryByText(t("workflowTemplates.joinResolveHint"))).not.toBeInTheDocument();
  fireEvent.click(retry);
  await vi.waitFor(() => expect(retry).not.toBeInTheDocument());
  expect(view.getByRole("button", { name: t("workflowTemplates.retryJoin") })).toBeEnabled();
});

it.each(["en", "ko"] as const)("shows translated project launch navigation in %s", async (locale) => {
  await loadLocaleMessages(locale);
  setLocale(locale);
  const target = { projectRoot: "/workspace/other", projectName: "Other workspace" };
  const { api } = mount([], [template], [], [project, target]);
  api.addWorkBoardItem.mockResolvedValue({ status: "created", itemId: item.id, item: { ...item, ...target } });
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: item.title } });
  fireEvent.change(library.getByLabelText(t("workflowTemplates.scope")), { target: { value: target.projectRoot } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  expect(await screen.findByText(t("workflowTemplates.workItemCreatedInProject", { project: target.projectName }))).toHaveTextContent(target.projectName);
  expect(screen.getByRole("button", { name: t("workflowTemplates.openInProject", { project: target.projectName }) })).toHaveTextContent(target.projectName);
  for (const key of ["workItemCreatedInProject", "openInProject", "openProjectRunDescription", "projectUnavailable"]) {
    const catalogKey = `workflowTemplates.${key}`;
    expect(messages[locale]).toHaveProperty([catalogKey]);
    expect(screen.queryByText(catalogKey)).toBeNull();
  }
});

it("opens a parked gate when All Projects already displays the target project", async () => {
  const { api, opened, openProject } = mount([], [template], [], [project], true);
  const { runId: _runId, runStatus: _runStatus, templateRunState: _templateRunState, ...navigation } = item;
  const gate = {
    kind: "stage-gate" as const, binding: { runId: "run-a", stageId: "summarize", attempt: 1, resultHash: graphHash },
    result: "Parked result for this project", arrivedAt: at,
  };
  const row = { ...item, ...project, runPin: pin, pendingWorkflowDecisions: [gate] };
  api.addWorkBoardItem.mockResolvedValue({ status: "created", itemId: item.id, item: { ...navigation, ...project } });
  api.listWorkBoard.mockImplementation(async () => ({ status: "ok", items: opened.all ? [navigation] : [row] }));
  api.getWorkBoardItem.mockImplementation(async () => ({ status: "found", item: row }));
  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: item.title } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  const open = await screen.findByRole("button", { name: t("workflowTemplates.openInProject", { project: project.projectName }) });
  expect(screen.queryByText(gate.result)).toBeNull();
  fireEvent.click(open);
  expect(openProject).toHaveBeenCalledExactlyOnceWith(project.projectRoot);
  const run = within(await screen.findByRole("dialog", { name: item.title }));
  expect(await run.findByText(gate.result)).toBeVisible();
  expect(run.getByRole("button", { name: t("workflowTemplates.approveStage") })).toBeEnabled();
});

it("draws a parked stage tool request in the selected project's Work Approvals queue", async () => {
  const parked = approvalRequest({
    id: "parked-tool", sessionId: "stage-child", toolName: "read_file",
    runStage: { stageId: "gather", stageName: "Gather reports", runAllowOffered: false },
    workBoardProjectApproval: { projectRoot: project.projectRoot, itemId: item.id, parked: true },
  }) as unknown as ApprovalRequest;
  const { surface } = mount([item], [template], [parked]);
  const queue = within(await screen.findByRole("region", { name: t("workApprovals.stageToolApprovals") }));
  expect(queue.getAllByText(t("toolApprovalDialog.runStage", { stage: "Gather reports" })).length).toBeGreaterThan(0);
  fireEvent.click(queue.getByTestId(TEST_IDS.approveButton));
  expect(vi.mocked(surface.decide).mock.calls.map(call => call[0])).toEqual(["parked-tool"]);
});

it("focuses the parked stage tool approval inside the run opened in another project", async () => {
  const target = { projectRoot: "/workspace/other", projectName: "Other workspace" };
  const row = { ...item, ...target, runPin: pin };
  const parked = approvalRequest({
    id: "parked-tool", sessionId: "stage-child", toolName: "read_file",
    runStage: { stageId: "gather", stageName: "Gather reports", runAllowOffered: false },
    workBoardProjectApproval: { projectRoot: target.projectRoot, itemId: item.id, parked: true },
  }) as unknown as ApprovalRequest;
  const { api, surface, openProject } = mount([], [template], [parked], [project, target]);
  api.addWorkBoardItem.mockResolvedValue({ status: "created", itemId: item.id, item: row });
  api.listWorkBoard.mockImplementation(async filter => ({
    status: "ok", items: filter?.projectRoot === target.projectRoot ? [row] : [],
  }));
  api.getWorkBoardItem.mockResolvedValue({ status: "found", item: row });

  const library = await templates();
  fireEvent.click(await library.findByRole("button", { name: template.name }));
  fireEvent.click(await library.findByRole("button", { name: t("workflowTemplates.startRun") }));
  fireEvent.change(library.getByLabelText(t("workflowTemplates.workTitle")), { target: { value: item.title } });
  fireEvent.change(library.getByLabelText(t("workflowTemplates.scope")), { target: { value: target.projectRoot } });
  fireEvent.click(library.getByRole("button", { name: t("workflowTemplates.createAndRun") }));
  fireEvent.click(await screen.findByRole("button", { name: t("workflowTemplates.openInProject", { project: target.projectName }) }));

  expect(openProject).toHaveBeenCalledExactlyOnceWith(target.projectRoot);
  const run = within(await screen.findByRole("dialog", { name: item.title }));
  const approval = run.getByRole("region", { name: t("workApprovals.stageToolApprovals") });
  await waitFor(() => expect(approval).toHaveFocus());
  const approve = within(approval).getByTestId(TEST_IDS.approveButton);
  expect(approve).toBeEnabled();
  fireEvent.click(approve);
  expect(vi.mocked(surface.decide).mock.calls.map(call => call[0])).toEqual(["parked-tool"]);
});

it("uses the decision gesture message when no gesture accompanies approval", async () => {
  const binding = { runId: "run-a", stageId: "summarize", attempt: 1, resultHash: graphHash };
  const view = render(<WorkflowDecisionCard itemId={item.id} onChanged={vi.fn()}
    api={{ decideWorkStage: vi.fn().mockResolvedValue({ ok: false, reason: "user-gesture-required" }), decideWorkJoin: vi.fn(), openWorkBoardJoin: vi.fn() }}
    review={{ kind: "stage-gate", binding, result: "Ready", arrivedAt: at }} />);
  fireEvent.click(view.getByRole("button", { name: t("workflowTemplates.approveStage") }));
  expect(await view.findByText(t("workflowTemplates.decideWithGesture"))).toBeVisible();
  expect(view.queryByText(t("reasonCodes.user-gesture-required"))).toBeNull();
});

it.each(["running", "resuming"] as const)("keeps a %s template run in progress when its launch returns parked", async templateRunState => {
  const { finish } = mount([{ ...item, runPin: pin, templateRunState }]);
  await screen.findByRole("button", { name: item.title });
  finish({ itemId: item.id, status: "awaiting_approval", at });
  const chip = await screen.findByTestId("work-board-live-chip");
  expect(chip).toHaveAttribute("data-phase", "executing");
  expect(screen.queryByText(t("workBoard.liveChipAwaitingApproval"), { exact: false })).toBeNull();
  expect(screen.queryByText(t("workBoard.liveNarrationWaiting"))).toBeNull();
});

it("shows the review waiting chip when a template run parks at a human gate", async () => {
  const { finish } = mount([{ ...item, runPin: pin, templateRunState: "awaiting_review" }]);
  await screen.findByRole("button", { name: item.title });
  finish({ itemId: item.id, status: "awaiting_approval", at });
  const chip = await screen.findByTestId("work-board-live-chip");
  expect(chip).toHaveAttribute("data-state", "awaiting-review");
  expect(chip).toHaveClass("bg-signal-wash", "text-foreground");
  expect(chip).toHaveAttribute("data-signal", "approval");
  expect(chip).toHaveTextContent(t("workBoard.liveChipAwaitingReview"));
  expect(chip).not.toHaveTextContent(t("workBoard.liveChipExecuting"));
  // The review arm of the needs-you predicate: the card is the decision plate.
  const card = screen.getByTestId("work-board-card");
  expect(card).toHaveClass(DECISION_PLATE);
  expect(card).toHaveAttribute("data-signal", "approval");
});

it.each([
  { templateRunState: "awaiting_retry", chipState: "awaiting-retry", noticeKey: "workflowTemplates.retryNeeded" },
  { templateRunState: "attempts_exhausted", chipState: "attempts-exhausted", noticeKey: "workflowTemplates.attemptsExhausted" },
] as const)("shows $templateRunState on the Board card, in the workflow, and in its open run log", async ({ templateRunState, chipState, noticeKey }) => {
  mount([{
    ...item, runPin: pin, templateRunState,
    runHistory: [{ runId: "run-a", startedAt: at, status: "executing" }],
  }]);
  const notice = t(noticeKey);
  const chip = await screen.findByTestId("work-board-live-chip");
  expect(chip).toHaveAttribute("data-state", chipState);
  expect(chip).toHaveTextContent(notice);
  fireEvent.click(screen.getByRole("button", { name: t("workflowTemplates.openRun") }));
  const workflow = within(await screen.findByRole("dialog", { name: item.title }));
  expect(workflow.getByRole("status")).toHaveTextContent(notice);
  expect(workflow.getByRole("button", { name: t("workBoard.liveStop") })).toBeEnabled();
  expect(workflow.queryByText(t("workflowTemplates.noPendingDecision"))).toBeNull();
  fireEvent.click(workflow.getByRole("button", { name: t("workBoard.runHistoryHeading") }));
  const history = within(await screen.findByTestId("work-board-run-history"));
  expect(history.getByRole("button", { name: new RegExp(notice) })).toBeVisible();
});

it.each(["en", "ko"] as const)("shows a stage's reported failure with its reason on the Board card and in the stage evidence in %s", async locale => {
  await loadLocaleMessages(locale);
  setLocale(locale);
  const reported = { what: "The input folder is missing", evidence: "read_file said not found" };
  mount([{
    ...item, runPin: pin, templateRunState: "awaiting_retry", reportedFailure: { stageId: "gather", what: reported.what },
    runHistory: [{ runId: "run-a", startedAt: at, status: "executing" }],
  }]);
  const line = await screen.findByTestId("work-board-reported-failure");
  expect(line).toHaveTextContent(t("workBoard.reportedFailure", { what: reported.what }));
  cleanup();
  render(<WorkflowStageEvidence stageName={id => id}
    stage={{ stageId: "gather", attempt: 1, status: "failed", failure: "reported", reportedFailure: reported }} />);
  expect(screen.getByText(t("workflowTemplates.reportedFailure"))).toBeVisible();
  expect(screen.getByText(reported.what)).toBeVisible();
  expect(screen.getByText(reported.evidence)).toBeVisible();
});
