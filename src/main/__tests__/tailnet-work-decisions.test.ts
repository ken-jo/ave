import { testSurface } from "../../__tests__/support/approval-surface.js";
import { STAGE_REPORT_FAILURE_TOOL } from "../../shared/workflow-template-types.js";
import { join, win32 } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { placeWindowsProjectRoots } from "../../__tests__/support/windows-project-roots.js";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { parseTailnetWorkDecision } from "../../api/tailnet-work-decision-input.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import * as allowedDirectories from "../../permissions/allowed-directories.js";
import { buildSingleFlightAgentActionApprover } from "../../permissions/agent-action-approver.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { cardHost, FIRST } from "../../api/__tests__/app-command-card-fixtures.js";
import { createLocalApi } from "../../api/local-api.js";
import { buildAppCommandCardApprover } from "../local-api-server.js";
import { foldCanonicalPathSeparators } from "../../permissions/sensitive-paths.js";
import type { TailnetRequestedOutputDecision, TailnetWorkDecisionRequest } from "../../shared/tailnet-work-decisions.js";
import { watchPermissionEvents } from "../../__tests__/support/permission-events.js";
import { ToolRegistry } from "../../tools/registry.js";
import { autoStageOf, emptyStageEnvelope, stageOf } from "../../work-board/workflow/__tests__/stage-fixtures.js";
import { stageRunHarness } from "../../work-board/workflow/__tests__/stage-run-harness.js";
import { createHostGit } from "../../work-board/workflow/host-git.js";
import { createRequestedOutputHooks, requestedOutputHash } from "../../work-board/workflow/requested-outputs.js";
import { RoutinesStore } from "../routines-store.js";
import { createTailnetWorkDecisions } from "../tailnet-work-decisions.js";
import { itemDigestOf, planHashOf } from "../work-board-store.js";
import type { RemoteWorkDecisionEvidence } from "../workflow-template-decision.js";

setupCommittedAveHome("tailnet-work-decisions-");

const logCaptures: ReturnType<typeof watchPermissionEvents>[] = [];
afterEach(() => { for (const capture of logCaptures.splice(0).reverse()) capture.mockRestore(); });

const base = { id: "0f3b6ea5-4de9-444e-9aee-8a1691e2e005", scope: "7e63f524-3125-445f-a4c0-726cf9341848" };
const login = "owner@example.com";
const existingOutput = "a".repeat(64);
const staleHash = "b".repeat(64);
const privateNote = "Do not put this note in the audit";
const evidence = { login, conversationId: "active-conversation", authority: { refreshCurrent: async () => true, isCurrent: () => true } };

function fromWire(request: TailnetWorkDecisionRequest): TailnetWorkDecisionRequest {
  const parsed = parseTailnetWorkDecision(JSON.parse(JSON.stringify(request)));
  if (!parsed) throw new Error(`Invalid listed binding for ${request.kind}`);
  return parsed;
}

async function fixture(options: Parameters<typeof stageRunHarness>[0] = {}, approvalGate?: ApprovalGate) {
  const h = await stageRunHarness({ observeRunWork: true, ...options });
  const routines = new RoutinesStore(join(h.dir, "routines.json"));
  routines.bindTemplateAttachments(h.templates);
  const log = vi.fn<(event: Record<string, unknown>) => void>();
  logCaptures.push(watchPermissionEvents(event => { if (event.event === "remote_work_decision") log(event); }));
  const settings = DEFAULT_SETTINGS;
  const runtime = createTailnetWorkDecisions({
    workBoardStore: h.board, workBoardEngine: h.engine, workflowTemplateStore: h.templates, routinesStore: routines,
    settingsService: { get: key => settings[key] }, toolRegistry: new ToolRegistry(), approvalGate,
  });
  if (!runtime) throw new Error("Work decision runtime unavailable");
  return { h, routines, log, runtime, decide: (request: TailnetWorkDecisionRequest) => runtime.decide(request, evidence) };
}

it("decides the current stored plan and logs the remote decision without private data", async () => {
  const { h, decide, log } = await fixture();
  await h.runThenEnd(async () => {
    const created = await h.board.create({ title: "Review work" });
    if (created.status !== "created") throw new Error("Work item not created");
    const runId = "c8de5e75-4faf-4483-9442-006329248094";
    const plan = "Plan contents stay on the work item";
    await h.board.beginRun(created.itemId, runId, "2026-01-01T00:00:00Z");
    await h.board.setPlanAwaitingApproval(created.itemId, { runId, plan, runSessionId: "plan-session", revision: 1, itemDigest: itemDigestOf(created.item) });
    const request = { ...base, kind: "plan", itemId: created.itemId, input: { runId, planHash: staleHash, decision: "reject", note: privateNote } } as const;
    await expect(decide(request)).resolves.toEqual({ ok: false, error: "plan_mismatch" });
    expect(log).not.toHaveBeenCalled();
    await expect(decide({ ...request, input: { ...request.input, planHash: planHashOf(plan) } })).resolves.toEqual({ ok: true, kind: "plan", status: "rejected" });
    expect(log).toHaveBeenCalledOnce();
    const data = log.mock.calls[0][0];
    expect(data).toMatchObject({ origin: "tailnet-surface", runId, decision: "rejected" });
    expect(JSON.stringify(data)).not.toContain(privateNote);
    expect(JSON.stringify(data)).not.toContain(plan);
    expect(JSON.stringify(data)).not.toContain(login);
    expect(h.children).toHaveLength(0);
  });
});

it.each(["stage", "join"] as const)("binds a remote %s decision to the current work identity and hash", async kind => {
  const { h, decide, log, runtime } = await fixture({
    integrate: () => ({ ok: false, conflict: { conflictHash: existingOutput, reason: "merge-conflict", files: [] } }),
  });
  await h.runThenEnd(async () => {
    const stageId = "aaaaaaaaaaaa401081234567bbbbbbbb";
    const version = await h.confirm(kind === "stage" ? [stageOf(stageId)] : [autoStageOf("a")]);
    const itemId = await h.addItem(version);
    const start = h.start(itemId, h.local(version));
    (await h.untilLive(1, itemId))[0].finish();
    await start;
    const offered = (await runtime.list(evidence)).find(review => review.kind === kind);
    if (!offered || (offered.kind !== "stage" && offered.kind !== "join")) throw new Error("Missing gate review");
    const { binding } = offered;
    if (offered.kind === "stage") {
      const request = { ...base, kind: offered.kind, ...offered.binding, input: { ...offered.binding.input, decision: "reject", note: privateNote } } as const;
      await expect(decide(fromWire({ ...request, input: { ...request.input, resultHash: staleHash } }))).resolves.toEqual({ ok: false, error: "result_mismatch" });
      expect(log).not.toHaveBeenCalled();
      await expect(decide(fromWire(request))).resolves.toEqual({ ok: true, kind, status: "rejected" });
      expect(log.mock.calls[0]?.[0]).toMatchObject({ stageId });
    } else {
      const request = { ...base, kind: offered.kind, ...offered.binding, input: { ...offered.binding.input, decision: "reject" } } as const;
      await expect(decide(fromWire({ ...request, input: { ...request.input, conflictHash: staleHash } }))).resolves.toEqual({ ok: false, error: "conflict_mismatch" });
      expect(log).not.toHaveBeenCalled();
      await expect(decide(fromWire(request))).resolves.toEqual({ ok: true, kind });
      expect(log.mock.calls[0]?.[0]).toMatchObject({ joinId: "step-1", generation: offered.binding.input.generation });
    }
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain(privateNote);
    expect(log.mock.calls[0][0]).toMatchObject({ origin: "tailnet-surface", runId: binding.input.runId, decision: kind === "join" ? "reject" : "rejected" });
  });
});

it("rejects a stale template revision and starts only the exact confirmed remote version", async () => {
  const { h, decide, log } = await fixture();
  await h.runThenEnd(async () => {
    const record = await h.templates.draft(null, { name: "Work", scope: { kind: "all" }, stages: [stageOf("a")], edges: [] });
    const draft = record.draft;
    if (!draft) throw new Error("No draft");
    const request = { ...base, kind: "template-confirmation", templateId: record.template.id, input: { expectedGraphHash: draft.graphHash, expectedDraftRevision: draft.revision } } as const;
    await expect(decide({ ...request, input: { ...request.input, expectedDraftRevision: "prior-draft" } })).resolves.toEqual({ ok: false, error: "stale-draft" });
    const confirmed = await decide(request);
    if (!confirmed.ok || confirmed.kind !== "template-confirmation") throw new Error("Template not confirmed");
    const start = { ...base, kind: "create-and-run", input: { title: "Remote work", ...confirmed.pin } } as const;
    await expect(decide({ ...start, input: { ...start.input, graphHash: staleHash } })).resolves.toEqual({ ok: false, error: "graph-hash-mismatch" });
    expect(h.children).toHaveLength(0);
    const result = await decide(start);
    if (!result.ok || result.kind !== "create-and-run") throw new Error("Template not started");
    const run = await h.runOf(result.runId);
    expect(run).toMatchObject({ pin: confirmed.pin, runStartedBy: { kind: "tailnet-create-and-run", pin: confirmed.pin } });
    expect(await h.item(result.itemId)).not.toHaveProperty("remoteProvisional");
    expect(await h.board.list()).toMatchObject({ items: [expect.objectContaining({ id: result.itemId })] });
    const [child] = await h.untilLive(1, result.itemId);
    expect(child.input).not.toHaveProperty("remoteControllerAuthority");
    expect(log).toHaveBeenCalledTimes(2);
    const { confirmation } = await h.templates.resolveVersion(confirmed.pin);
    expect(log.mock.calls[0][0]).toMatchObject({ kind: "template-confirmation", auditId: confirmation.auditId });
  });
});

it("lists and binds the registered Windows project when a template uses native separators", async () => {
  placeWindowsProjectRoots();
  const nativeRoot = win32.join("C:\\", "Projects", "Selected");
  const otherNativeRoot = win32.join("C:\\", "Projects", "Selected-neighbor");
  const host = process.platform;
  const [root, otherRoot] = (() => {
    setProcessPlatform("win32");
    try { return [foldCanonicalPathSeparators(nativeRoot), foldCanonicalPathSeparators(otherNativeRoot)]; }
    finally { setProcessPlatform(host); }
  })();
  expect(root).toBe("c:/Projects/Selected");

  const { h, runtime, decide } = await fixture();
  await h.runThenEnd(async () => {
    const allowed = vi.spyOn(allowedDirectories, "sanitizeRuntimeAllowedDirectories").mockReturnValue([root, otherRoot]);
    const create = vi.spyOn(h.board, "create").mockResolvedValue({ status: "invalid", reason: "board-unavailable" });
    try {
      const version = await h.confirm([stageOf("a")], { scope: { kind: "project", projectRoot: nativeRoot } });
      const review = (await runtime.list(evidence)).find(entry => entry.kind === "create-and-run");
      expect(review).toMatchObject({ binding: { input: { projectRoot: root } }, review: { projects: [{ projectRoot: root }] } });

      const start = { ...base, kind: "create-and-run", input: { ...h.pinOf(version), title: "Scoped work" } } as const;
      await expect(decide(start)).resolves.toEqual({ ok: false, error: "project-mismatch" });
      await expect(decide({ ...start, input: { ...start.input, projectRoot: otherNativeRoot } })).resolves.toEqual({ ok: false, error: "project-mismatch" });
      expect(create).not.toHaveBeenCalled();
      await expect(decide({ ...start, input: { ...start.input, projectRoot: nativeRoot } })).resolves.toEqual({ ok: false, error: "work-item-create-refused" });
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectRoot: root }), expect.anything());
    } finally {
      create.mockRestore();
      allowed.mockRestore();
    }
  });
});

it("attaches a schedule with the exact pin and removes a routine created for a refused attachment", async () => {
  const { h, decide, routines, log } = await fixture();
  await h.runThenEnd(async () => {
    const version = await h.confirm([stageOf("a", { envelope: emptyStageEnvelope() })]);
    const pin = h.pinOf(version);
    const request = { ...base, kind: "schedule-attachment", input: { ...pin, expectedScope: { kind: "all" }, schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } } } } as const;
    expect(parseTailnetWorkDecision({ ...request, input: { ...request.input, changesProjectFiles: true } })).toBeNull();
    await expect(decide({ ...request, input: { ...request.input, graphHash: staleHash } })).resolves.toEqual({ ok: false, error: "graph-hash-mismatch" });
    expect(routines.list()).toEqual([]);
    const result = await decide(request);
    if (!result.ok || result.kind !== "schedule-attachment") throw new Error("Schedule not attached");
    const attachment = await h.templates.getAttachment(result.attachmentId);
    expect(attachment).toMatchObject({ ...pin, who: login, origin: "tailnet-surface", scheduleId: result.scheduleId, auditId: expect.any(String) });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatchObject({ kind: "schedule-attachment", auditId: attachment?.auditId });
  });
});

it.each(["archived pin", "last failure"] as const)("includes the desktop schedule's %s when reviewing reattachment", async detail => {
  const { h, decide, routines, runtime } = await fixture();
  await h.runThenEnd(async () => {
    const prior = h.pinOf(await h.confirm([stageOf("prior", { envelope: emptyStageEnvelope() })]));
    const next = h.pinOf(await h.confirm([stageOf("next", { envelope: emptyStageEnvelope() })]));
    const attached = await decide({ ...base, kind: "schedule-attachment", input: {
      ...prior, expectedScope: { kind: "all" }, schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } },
    } });
    if (!attached.ok || attached.kind !== "schedule-attachment") throw new Error("Schedule not attached");
    if (detail === "archived pin") {
      await h.templates.archive(prior.templateId);
    } else {
      const fired = await routines.markFired(attached.scheduleId);
      if (!fired?.lastFiredAt) throw new Error("Schedule not fired");
      await routines.recordRunOutcome(attached.scheduleId, fired.lastFiredAt, { ok: false, kind: "error", reason: "Stage failed" });
    }
    const offered = (await runtime.list(evidence)).find(review =>
      review.kind === "schedule-attachment" && review.binding.input.templateId === next.templateId);
    if (offered?.kind !== "schedule-attachment") throw new Error("Missing reattachment review");
    if (detail === "archived pin") {
      expect(offered.review.existingPin).toEqual(prior);
    } else {
      const [desktop] = (await routines.listScheduleDisplay()).routines;
      expect(desktop.lastFailure).toMatchObject({ kind: "error", reason: "Stage failed" });
      expect(offered.review.routine?.lastFailure).toEqual(desktop.lastFailure);
    }
  });
});

it("withholds the prior schedule pin after its current template scope leaves the authorized projects", async () => {
  const { h, decide, routines, runtime } = await fixture();
  await h.runThenEnd(async () => {
    const prior = h.pinOf(await h.confirm([stageOf("prior", { envelope: emptyStageEnvelope() })]));
    const next = h.pinOf(await h.confirm([stageOf("next", { envelope: emptyStageEnvelope() })]));
    const attached = await decide({ ...base, kind: "schedule-attachment", input: {
      ...prior, expectedScope: { kind: "all" }, schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } },
    } });
    if (!attached.ok || attached.kind !== "schedule-attachment") throw new Error("Schedule not attached");
    await h.confirm([stageOf("prior")], {
      id: prior.templateId, scope: { kind: "project", projectRoot: h.dir },
    });
    const [desktop] = (await routines.listScheduleDisplay()).routines;
    expect(desktop.templateAttention).toBe("scope-changed");
    const reviews = await runtime.list(evidence);
    expect(reviews.some(review => review.kind === "create-and-run" && review.binding.input.templateId === prior.templateId)).toBe(false);
    const offered = reviews.find(review =>
      review.kind === "schedule-attachment" && review.binding.input.templateId === next.templateId);
    if (offered?.kind !== "schedule-attachment") throw new Error("Missing reattachment review");
    expect(offered.review).not.toHaveProperty("existingPin");
  });
});

it("approves an ordinary stage gate through the authenticated remote dispatcher", async () => {
  const { h, decide, runtime } = await fixture();
  await h.runThenEnd(async () => {
    const version = await h.confirm([stageOf("review", { envelope: emptyStageEnvelope() })]);
    const itemId = await h.addItem(version);
    const start = h.start(itemId, h.local(version));
    (await h.untilLive(1, itemId))[0].finish();
    await start;
    const offered = (await runtime.list(evidence)).find(review => review.kind === "stage" && review.binding.itemId === itemId);
    if (offered?.kind !== "stage") throw new Error("Missing stage review");
    expect(offered.binding.input).not.toHaveProperty("outputHash");
    await expect(decide(fromWire({ ...base, kind: "stage", itemId, input: { ...offered.binding.input, decision: "approve" } })))
      .resolves.toEqual({ ok: true, kind: "stage", status: "approved" });
    await h.until(itemId, row => row.runStatus === "completed");
  });
});

it.each(["reject", "request_changes"] as const)("requires a local approver for an output-bearing gate and permits remote %s", async decision => {
  const invoke = vi.fn();
  const { h, decide, runtime, log } = await fixture({
    workflow: { outputs: createRequestedOutputHooks(createHostGit(), { invoke }, process.cwd()) },
  });
  await h.runThenEnd(async () => {
    const decl = { kind: "external-write", toolName: "publish_note", owner: "plugin", ownerId: "notes" } as const;
    const version = await h.confirm([stageOf("a", { requestedOutputs: [decl] })]);
    const itemId = await h.addItem(version);
    const start = h.start(itemId, h.local(version));
    const [child] = await h.untilLive(1, itemId);
    const { stageOutputTool, projectRoot } = child.input;
    if (!stageOutputTool || !projectRoot) throw new Error("Missing stage output intake");
    await expect(stageOutputTool.execute({
      toolName: decl.toolName, owner: decl.owner, ownerId: decl.ownerId, args: { body: "Local only" }, summary: "Publish note",
    }, { cwd: projectRoot, metadata: {}, extraAllowedDirectories: [] })).resolves.toMatchObject({ isError: false });
    child.finish();
    await start;

    const { runId, stageRuns: [stage] } = await h.item(itemId);
    const outputHash = requestedOutputHash(stage);
    if (!runId || !stage.resultHash || !outputHash) throw new Error("Missing pending output binding");
    const binding = { runId, stageId: stage.stageId, attempt: stage.attempt, resultHash: stage.resultHash, outputHash };
    const request = { ...base, kind: "stage", itemId, input: { ...binding, decision: "approve" } } as const;
    await expect(decide(fromWire(request))).resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
    await expect(decide({ ...request, input: { ...request.input, outputHash: staleHash } }))
      .resolves.toEqual({ ok: false, error: "output_mismatch" });
    expect((await h.item(itemId)).stageRuns[0]).toMatchObject({ gate: { status: "pending" } });
    expect((await h.item(itemId)).stageRuns[0].outputExecutions).toBeUndefined();
    expect(log).not.toHaveBeenCalled();

    const offered = (await runtime.list(evidence)).find(offer => offer.kind === "stage");
    expect(offered).toMatchObject({ binding: { itemId, input: binding } });
    expect(offered?.review).not.toHaveProperty("outputs");
    await expect(decide(fromWire({ ...request, input: { ...binding, decision, note: "Revise the note" } })))
      .resolves.toEqual({ ok: true, kind: "stage", status: decision === "reject" ? "rejected" : "changes_requested" });
    expect(invoke).not.toHaveBeenCalled();
    if (decision === "request_changes") (await h.untilLive(1, itemId))[0].finish();
  });
});

it("dispatches requested outputs only while their owner is registered", async () => {
  const { h, decide, runtime, log } = await fixture({
    workflow: { outputs: createRequestedOutputHooks(createHostGit(), { invoke: vi.fn() }, process.cwd()) },
  });
  await h.runThenEnd(async () => {
    const decl = { kind: "external-write", toolName: "publish_note", owner: "plugin", ownerId: "notes" } as const;
    const version = await h.confirm([stageOf("a", { requestedOutputs: [decl] })]);
    const itemId = await h.addItem(version);
    const start = h.start(itemId, h.local(version));
    (await h.untilLive(1, itemId))[0].finish();
    await start;
    const { runId } = await h.item(itemId);
    if (!runId) throw new Error("No pending run");
    const outputs = [
      { id: "first", decl, args: "{}", summary: "First output" },
      { id: "second", decl, args: "{}", summary: "Second output" },
    ];
    const stored = await h.board.updateRun(itemId, runId, run => ({
      ...run, stageRuns: run.stageRuns.map(stage => ({
        ...stage, requestedOutputs: outputs,
      })),
    }));
    if (stored.status !== "stored") throw new Error("Could not store pending outputs");
    const stage = stored.run.stageRuns[0];
    const outputHash = requestedOutputHash(stage);
    if (!outputHash) throw new Error("Missing pending output binding");
    const input = { itemId, runId, stageId: "a", attempt: 1, outputHash, decision: "approve" } as const;
    const request = { ...base, kind: "requested-output", input } as const;
    expect(parseTailnetWorkDecision(request)).toEqual(request);
    expect(parseTailnetWorkDecision({ ...request, input: { ...input, outputId: "first" } })).toBeNull();
    await expect(decide(request)).resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
    const reject = { ...request, input: { ...input, decision: "reject" } } as const;
    await expect(decide(reject)).resolves.toEqual({ ok: false, error: "requested-output-unavailable" });
    const handler = vi.fn(async (_decision: TailnetRequestedOutputDecision) => ({ ok: true as const }));
    const list = vi.fn(async () => ({ outputs }));
    const remove = runtime.registerRequestedOutputDecision({ decide: handler, list });
    const { decision: _decision, ...binding } = input;
    const reviews = await runtime.list(evidence);
    expect(reviews).toContainEqual({ kind: "requested-output", deny: "reject", binding: { input: binding }, review: { outputs } });
    const offered = reviews.find(review => review.kind === "requested-output");
    if (!offered) throw new Error("Missing requested-output review");
    expect(list).toHaveBeenCalledWith(binding, expect.objectContaining({ login, conversationId: evidence.conversationId }));
    await expect(decide({ ...request, input: { ...input, runId: "stale-run" } })).resolves.toEqual({ ok: false, error: "run_mismatch" });
    await expect(decide({ ...request, input: { ...input, outputHash: staleHash } })).resolves.toEqual({ ok: false, error: "output_mismatch" });
    await expect(decide(fromWire({ ...base, kind: offered.kind, input: { ...offered.binding.input, decision: "approve" } })))
      .resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
    await expect(decide(fromWire({ ...base, kind: offered.kind, input: { ...offered.binding.input, decision: "reject" } })))
      .resolves.toEqual({ ok: true, kind: "requested-output" });
    const { itemId: _itemId, ...stageBinding } = input;
    await expect(decide({ ...base, kind: "stage", itemId, input: { ...stageBinding, resultHash: stage.resultHash ?? "" } }))
      .resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
    expect(handler).toHaveBeenLastCalledWith(reject.input, expect.objectContaining({ login, conversationId: evidence.conversationId }), undefined);
    expect((await h.item(itemId)).stageRuns[0].gate).toMatchObject({ status: "pending" });
    expect(h.children).toHaveLength(1);
    remove();
    expect(await runtime.list(evidence)).not.toContainEqual(expect.objectContaining({ kind: "requested-output" }));
    await expect(decide(reject)).resolves.toEqual({ ok: false, error: "requested-output-unavailable" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

it("leaves a plan pending when authority is lost in its board transaction", async () => {
  const { h, runtime, log } = await fixture();
  await h.runThenEnd(async () => {
    const created = await h.board.create({ title: "Review work" });
    if (created.status !== "created") throw new Error("Work item not created");
    const runId = "queued-plan";
    const plan = "A pending plan";
    await h.board.beginRun(created.itemId, runId, "2026-01-01T00:00:00Z");
    await h.board.setPlanAwaitingApproval(created.itemId, { runId, plan, runSessionId: "plan-session", revision: 1, itemDigest: itemDigestOf(created.item) });
    const queued = deferred<void>();
    const release = deferred<void>();
    const authority = { refreshCurrent: async () => { queued.resolve(); await release.promise; return true; }, isCurrent: () => false };
    const result = runtime.decide({ ...base, kind: "plan", itemId: created.itemId, input: { runId, planHash: planHashOf(plan), decision: "approve" } }, { ...evidence, authority });
    await queued.promise;
    release.resolve();
    await expect(result).resolves.toEqual({ ok: false, error: "remote-controller-authority-revoked" });
    expect((await h.item(created.itemId)).planApproval).toMatchObject({ status: "pending" });
    expect(h.children).toHaveLength(0);
    expect(log).not.toHaveBeenCalled();
  });
});

it("shares the desktop review binding for a conversation proposal and makes owner-initiated denial local", async () => {
  const { h, runtime, decide } = await fixture();
  await h.runThenEnd(async () => {
    const draft = { name: "Review this graph", scope: { kind: "all" as const }, stages: [stageOf("a", { envelope: emptyStageEnvelope() })], edges: [] };
    const proposal = h.templates.propose(evidence.conversationId, draft);
    const hidden = h.templates.propose("other-conversation", { ...draft, name: "Other conversation" });
    const reviews = await runtime.list(evidence);
    expect(reviews).not.toContainEqual(expect.objectContaining({ binding: expect.objectContaining({ templateId: hidden.id }) }));
    const confirmation = reviews.find(review => review.kind === "template-confirmation");
    if (!confirmation) throw new Error("Missing confirmation review");
    expect(confirmation).toMatchObject({ deny: "dismiss", review: proposal.draft });
    const confirmationRequest = { ...base, kind: confirmation.kind, ...confirmation.binding };
    expect(parseTailnetWorkDecision(confirmationRequest)).toEqual(confirmationRequest);
    expect(parseTailnetWorkDecision({ ...confirmationRequest, input: { ...confirmation.binding.input, decision: "reject" } })).toBeNull();
    expect(parseTailnetWorkDecision({ ...confirmationRequest, input: { ...confirmation.binding.input, expectedDraftRevision: "bad revision" } })).toBeNull();
    await expect(decide(fromWire(confirmationRequest))).resolves.toMatchObject({ ok: true, kind: "template-confirmation" });

    const run = (await runtime.list(evidence)).find(review => review.kind === "create-and-run");
    if (!run) throw new Error("Missing run review");
    // The confirmed graph carries the host-added run-failure report tool in each envelope.
    const confirmedStages = draft.stages.map(stage => ({ ...stage, envelope: { ...stage.envelope, tools: [STAGE_REPORT_FAILURE_TOOL] } }));
    expect(run).toMatchObject({ deny: "dismiss", review: { name: draft.name, graph: { stages: confirmedStages, edges: [] } } });
    const runRequest = { ...base, kind: run.kind, ...run.binding };
    expect(parseTailnetWorkDecision(runRequest)).toMatchObject(runRequest);
    expect(parseTailnetWorkDecision({ ...runRequest, input: { ...runRequest.input, decision: "reject" } })).toBeNull();
    const started = await decide(fromWire(runRequest));
    if (!started.ok || started.kind !== "create-and-run") throw new Error("Template not started");
    expect(h.children).toHaveLength(1);
    (await h.untilLive(1, started.itemId))[0].finish();

    const scheduleRequest = { ...base, kind: "schedule-attachment", input: {
      templateId: run.binding.input.templateId, version: run.binding.input.version, graphHash: run.binding.input.graphHash,
      expectedScope: run.review.scope, schedule: { at: "2026-12-01T00:00:00.000Z" },
    } } as const;
    const attachment = await decide(scheduleRequest);
    if (!attachment.ok || attachment.kind !== "schedule-attachment") throw new Error("Missing schedule attachment");
    const schedule = (await runtime.list(evidence)).find(review => review.kind === "schedule-attachment");
    if (!schedule) throw new Error("Missing attachment review");
    expect(schedule).toMatchObject({ deny: "dismiss", binding: { input: { scheduleId: attachment.scheduleId } }, review: { existingPin: {
      templateId: run.binding.input.templateId, version: run.binding.input.version, graphHash: run.binding.input.graphHash,
    } } });
    const reattach = { ...base, kind: schedule.kind, ...schedule.binding };
    expect(parseTailnetWorkDecision(reattach)).toEqual(reattach);
    expect(parseTailnetWorkDecision({ ...reattach, input: { ...reattach.input, decision: "reject" } })).toBeNull();
    await expect(decide(fromWire(reattach))).resolves.toMatchObject({ ok: true, kind: "schedule-attachment", scheduleId: attachment.scheduleId });
  });
});

it.each(["stage", "requested-output"] as const)("commits a reviewed %s before its execution card is answered", async kind => {
  const gate = new ApprovalGate(() => null);
  const invocationStarted = deferred<void>();
  const execution = deferred<"done">();
  const invoke = vi.fn(async () => {
    invocationStarted.resolve();
    return await execution.promise;
  });
  const { h, runtime } = await fixture({ workflow: { outputs: createRequestedOutputHooks(createHostGit(), { invoke }, process.cwd()) } }, gate);
  const pageEvidence: RemoteWorkDecisionEvidence = { ...evidence, outputPage: { id: "review-page", controller: {
    kind: "tailnet-controller", actorId: "tailnet:owner", pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: base.scope },
    pairedShareGuard: { isCurrent: () => true, refreshCurrent: async () => true },
  } } };
  const decide = (request: TailnetWorkDecisionRequest, seen = pageEvidence) => runtime.decide(fromWire(request), seen);
  await h.runThenEnd(async () => {
    try {
      const decl = { kind: "external-write", toolName: "publish_note", owner: "plugin", ownerId: "notes" } as const;
      const version = await h.confirm([stageOf("a", { requestedOutputs: [decl] })]);
      const itemId = await h.addItem(version);
      const start = h.start(itemId, h.local(version));
      const [child] = await h.untilLive(1, itemId);
      const { stageOutputTool, projectRoot } = child.input;
      if (!stageOutputTool || !projectRoot) throw new Error("Missing stage output intake");
      const args = { body: "Content reserved for the execution card" };
      await stageOutputTool.execute({ toolName: decl.toolName, owner: decl.owner, ownerId: decl.ownerId, args, summary: "Publish note" },
        { cwd: projectRoot, metadata: {}, extraAllowedDirectories: [] });
      child.finish();
      await start;
      await runtime.outputSnapshot(pageEvidence);
      const reviews = await runtime.list(pageEvidence);
      const offered = reviews.find(review => review.kind === kind);
      if (!offered || (offered.kind !== "stage" && offered.kind !== "requested-output") || !offered.reviewHandle) throw new Error("Missing page-bound gate review");
      expect(JSON.stringify(reviews)).not.toContain(args.body);
      const request = offered.kind === "stage" ? { ...base, kind: offered.kind, itemId, input: { ...offered.binding.input, decision: "approve" as const } }
        : { ...base, kind: offered.kind, input: { ...offered.binding.input, decision: "approve" as const } };
      await expect(decide(request)).resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
      const reviewedRequest = { ...request, reviewHandle: offered.reviewHandle };
      await expect(decide(reviewedRequest, evidence)).resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
      const other = pageEvidence.outputPage && { ...pageEvidence, outputPage: { ...pageEvidence.outputPage, id: "another-page" } };
      await expect(decide(reviewedRequest, other)).resolves.toEqual({ ok: false, error: "requested-output-card-unavailable" });
      expect(invoke).not.toHaveBeenCalled();
      await expect(decide(reviewedRequest)).resolves.toMatchObject({ ok: true, kind });
      await invocationStarted.promise;
      expect((await h.stageRun(itemId, "a")).outputExecutions).toMatchObject([{ status: "pending" }]);
      execution.resolve("done");
      await h.drainRunWork();
      expect((await h.stageRun(itemId, "a")).outputExecutions).toMatchObject([{ status: "done" }]);
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      execution.resolve("done");
      gate.disposeAll();
    }
  });
});

it("lists an app-control card on the owner page while the work board cannot be read", async () => {
  const cards: ApprovalRequest[] = [];
  let cardShown!: () => void;
  const shown = new Promise<void>((resolve) => { cardShown = resolve; });
  const surface = { isDestroyed: () => false, send: (_channel: string, card: ApprovalRequest) => {
    if (typeof card?.hmac !== "string" || typeof card.toolName !== "string") return;
    cards.push(card);
    cardShown();
  } };
  const gate = new ApprovalGate(testSurface(surface));
  const approve = buildSingleFlightAgentActionApprover(gate);
  if (!approve) throw new Error("Expected an approver");
  const { h, runtime } = await fixture({}, gate);
  const host = cardHost();
  const api = createLocalApi({ ipc: host.ipc, conversationCommandPort: { execute: async () => ({ ok: false, error: "not-exercised" }) },
    mutations: host.port, approve: buildAppCommandCardApprover(approve) });
  const pageEvidence: RemoteWorkDecisionEvidence = { ...evidence, outputPage: { id: "owner-page", controller: {
    kind: "tailnet-controller", actorId: "tailnet:owner", pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: base.scope },
    pairedShareGuard: { isCurrent: () => true, refreshCurrent: async () => true },
  } } };
  await h.runThenEnd(async () => {
    vi.spyOn(h.board, "readApprovalItems").mockResolvedValue(undefined);
    const pending = api.run({ command: "conversation.delete", args: { ids: [FIRST] }, origin: "cli" });
    await shown;
    expect(cards).toHaveLength(1);
    const snapshot = await runtime.outputSnapshot(pageEvidence);
    expect(snapshot?.().outputCards).toEqual([expect.objectContaining({ requestId: cards[0].id, content: expect.objectContaining({ kind: "app-control" }) })]);
    gate.resolve(cards[0].id, { requestId: cards[0].id, choice: "deny-once", nonce: cards[0].nonce, hmac: cards[0].hmac }, "desk");
    await pending;
    expect(host.port.deleteConversations).not.toHaveBeenCalled();
  });
});
