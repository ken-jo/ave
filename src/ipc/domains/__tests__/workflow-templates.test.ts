import { COMMAND_LINE } from "../../../__tests__/support/turn-start.js";
import { t } from "../../../i18n/index.js";
import { STAGE_REPORT_FAILURE_TOOL } from "../../../shared/workflow-template-types.js";
import { emptyStageEnvelope } from "../../../work-board/workflow/__tests__/stage-fixtures.js";
import { trackPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { captureWorkBoardTestGesture, invokeWithWorkBoardTestKey, pressWorkBoardTestKey, workBoardTestSender } from "../../../__tests__/support/work-board-ipc.js";
import { beforeEach, expect, it, vi } from "vitest";
import * as Ajv2020Module from "ajv/dist/2020.js";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBuiltinTools } from "../../../boot/tools.js";
import { unusedNetworkFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { unknownToolEffects } from "../../../__tests__/support/tool-effect-resolver.js";
import { mintHostDecisionProof } from "../../../main/workflow-template-decision.js";
import { RoutinesStore } from "../../../main/routines-store.js";
import { futureIso } from "../../../main/__tests__/routines-fixture.js";
import { registerRoutineHandlers } from "../routines.js";
import { WorkflowTemplateStore } from "../../../main/workflow-template-store.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { createCallTool } from "../../../tools/call-tool.js";
import { toolInputErrors } from "../../../tools/input-schema.js";
import { createToolSearchTool } from "../../../tools/tool-search.js";
import { createWorkflowTemplateProposeTool } from "../../../tools/workflow-template-propose.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps, said, toolRound } from "../../../engine/__tests__/support/conversation-loop-fixtures.js";
import { patchLoopProvider } from "../../../engine/__tests__/support/subagent-loop-fixtures.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { resolveAuthorizedWorkspaceProject } from "../../../main/project-root-authorization.js";
import { isValidToolName } from "../../../tools/types.js";
import { graphHashOf, WorkflowTemplateError } from "../../../work-board/template-graph.js";
import { registerWorkBoardHandlers } from "../work-board.js";
import { ROUTINES, WORK_BOARD } from "../../../shared/ipc-channels.js";
import { validateHostRendererSender } from "../../gated.js";
import { ChangeSignal } from "../../../lib/change-signal.js";
import { runWithEffectGateContext } from "../../../permissions/effect-enforcement.js";
import type { IpcDeps } from "../../types.js";
import type { TemplateScope, TemplateVersion } from "../../../shared/workflow-template-types.js";
type Handler = (...args: unknown[]) => Promise<unknown>;
const h = vi.hoisted(() => new Map<string, Handler>());
function handler(channel: string): Handler {
  const listener = h.get(channel); if (!listener) throw new Error("Missing handler"); return listener;
}
vi.mock("electron", () => ({ ipcMain: { handle: (key: string, fn: Handler) => h.set(key, fn) } }));
vi.mock("../../gated.js", () => {
  const gated = {
    validateHostRendererSender: vi.fn((_event?: unknown) => true), auditUnauthorized: vi.fn(), UNAUTHORIZED_FRAME: { ok: false, error: "unauthorized-frame" },
    admitHostRendererSender: (event: unknown, channel: string) => {
      if (gated.validateHostRendererSender(event)) return true;
      gated.auditUnauthorized(channel);
      return false;
    },
  };
  return gated;
});
vi.mock("../../../main/project-root-authorization.js", () => ({ resolveAuthorizedWorkspaceProject: vi.fn(() => ({ authorized: false, project: null })) }));
vi.mock("../../window-fanout.js", () => ({ broadcastToAppWindows: vi.fn() }));
import { broadcastToAppWindows } from "../../window-fanout.js";
const graph = { name: "Template", scope: { kind: "all" }, stages: [{ id: "a", name: "A", goal: "Read", inputs: [], toolScope: "read", allowSubAgents: false, gate: { type: "human" } }], edges: [] };
const allScope = { kind: "all" } as const;
const gesture = { inputOrigin: "user-keyboard", userActivation: true };
const confirmTemplateWithGesture = async (event: ReturnType<typeof setup>["event"], id: string, request: unknown) =>
  handler(WORK_BOARD.templateConfirm)(event, id, request, await captureWorkBoardTestGesture(handler, event, WORK_BOARD.templateConfirm, id, request));
const permissionEvents = trackPermissionEvents();

function setup(extra: Partial<IpcDeps> = {}) {
  const sender = workBoardTestSender(); const window = { isDestroyed: () => false, webContents: sender };
  const changed = new ChangeSignal(() => {});
  const store = { list: vi.fn(async () => []), get: vi.fn(async (id: string) => ({ template: { id, scope: { kind: "all" }, currentVersion: 1 } })), draft: vi.fn(async () => { changed.emit(); return {}; }), confirmDraft: vi.fn(async () => { changed.emit(); return { version: { templateId: "t", version: 1 }, unattended: { ok: true } }; }), archive: vi.fn(async () => { changed.emit(); }), attachSchedule: vi.fn(async () => { changed.emit(); return {}; }), detachSchedule: vi.fn(async () => true), getAttachment: vi.fn(async () => ({ templateId: "t", scheduleId: "daily" })), changed };
  const remove = vi.fn(async () => true);
  const routinesStore = {
    list: vi.fn(() => [{ id: "daily", execution: "template-run" }]),
    writeTemplateAttachment: vi.fn(async (_id: string, _scope: TemplateScope, write: () => Promise<unknown>) => write()),
    withTemplateSchedule: vi.fn(async (_id: string, action: (remove: () => Promise<boolean>) => Promise<unknown>) => action(remove)),
  };
  const deps = { workflowTemplateStore: store, toolRegistry: new ToolRegistry(), routinesStore, getMainWindow: () => window, getAppWindows: () => [window], ...extra } as unknown as IpcDeps;
  registerWorkBoardHandlers(deps);
  registerRoutineHandlers(deps);
  return { store, remove, event: { sender, senderFrame: sender.mainFrame } };
}
beforeEach(() => { h.clear(); vi.mocked(validateHostRendererSender).mockReturnValue(true); vi.mocked(broadcastToAppWindows).mockClear(); });
const proposalToolName = "workflow_template_propose";
const reportDraft = {
  name: "Daily report",
  scope: { kind: "all" },
  stages: [
    { id: "gather", name: "Gather", goal: "Gather the daily source material", inputs: [], toolScope: "read", allowSubAgents: false,
      gate: { type: "auto", pass: { kind: "stage_ok" } } },
    { id: "review", name: "Review", goal: "Summarize the source material for review", inputs: ["gather"], toolScope: "read",
      allowSubAgents: false, gate: { type: "human" } },
  ],
  edges: [{ from: "gather", to: "review" }],
};
const reportEnvelope = {
  tools: [], writePaths: ["reports/**"], readRoots: [], network: [],
  commands: ["prepare-report"], mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [],
  outputs: [], budget: { rounds: 4, minutes: 3, costUsd: 0.1 },
};
const reportWithEnvelope = {
  ...reportDraft,
  stages: [
    reportDraft.stages[0],
    {
      ...reportDraft.stages[1], toolScope: "all", gate: { type: "auto", pass: { kind: "model_verdict" } },
      envelope: reportEnvelope,
    },
  ],
  setupCommands: reportEnvelope.commands,
};
// Normalization adds the host run-failure report tool to every stage envelope.
const normalizedReportStages = reportWithEnvelope.stages.map(stage => "envelope" in stage
  ? { ...stage, envelope: { ...stage.envelope, tools: [STAGE_REPORT_FAILURE_TOOL] } } : stage);
const reportSessionId = "report-session";

function proposalRegistry(store: WorkflowTemplateStore) {
  const registry = new ToolRegistry();
  const deps = { workflowTemplateStore: store, networkFetch: unusedNetworkFetch, singleHopNetworkFetch: unusedNetworkFetch };
  registerBuiltinTools(registry, { get: () => ({}) } as unknown as Parameters<typeof registerBuiltinTools>[1], deps);
  return registry;
}

async function withTemplateProposal<T>(body: (fixture: {
  store: WorkflowTemplateStore;
  path: string;
  event: ReturnType<typeof setup>["event"];
  propose: (draft: unknown, options?: { headless?: boolean; sessionId?: string }) => Promise<{ isError: boolean; output: string }>;
}) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "template-proposals-"));
  const path = join(directory, "templates.json");
  const store = new WorkflowTemplateStore(path);
  try {
    const registry = proposalRegistry(store);
    const { event } = setup({ workflowTemplateStore: store, toolRegistry: registry });
    const tool = registry.getVisibleTools().find(entry => entry.name === proposalToolName);
    if (!tool) throw new Error("Workflow template proposal tool is missing from host registration");
    return await body({ store, path, event, propose: (draft, { headless = false, sessionId = reportSessionId } = {}) =>
      tool.execute(draft, { cwd: directory, extraAllowedDirectories: [], metadata: { sessionId }, headless }) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it("registers a host-owned template proposal tool with a valid tool name", () => {
  const registry = proposalRegistry(new WorkflowTemplateStore(join(tmpdir(), "unused-templates.json")));
  const tool = registry.getVisibleTools().find(entry => entry.name === proposalToolName);
  expect(isValidToolName(proposalToolName)).toBe(true);
  expect(tool).toMatchObject({ name: proposalToolName, source: "builtin" });
  expect(tool?.pluginId).toBeUndefined();
});

interface ModelSchema { properties: Record<string, ModelSchema>; items: ModelSchema; required: string[]; maxLength?: number; maxItems?: number }

// Every form the tool description names: parallel stages, both automatic gates, an outward effect behind a human gate,
// an envelope whose owner fields stay empty, and a setup command repeated in the commands of the all-tools stage.
const shortsDraft = {
  name: "Shorts",
  description: "Publish one short video a day",
  scope: { kind: "all" },
  stages: [
    { id: "research", name: "Research topics", goal: "Find one topic", inputs: [], toolScope: "read", allowSubAgents: false, gate: { type: "auto", pass: { kind: "stage_ok" } } },
    { id: "script", name: "Script", goal: "Write the script", inputs: ["research"], toolScope: "read", allowSubAgents: false, gate: { type: "auto", pass: { kind: "model_verdict" } } },
    { id: "assets", name: "Assets", goal: "Generate the assets", inputs: ["research"], toolScope: "all", allowSubAgents: true, gate: { type: "auto", pass: { kind: "stage_ok" } },
      outputs: ["assets/**"], envelope: { ...reportEnvelope, writePaths: ["assets/**"] } },
    { id: "assemble", name: "Assemble", goal: "Assemble the video", inputs: ["script", "assets"], toolScope: "read", allowSubAgents: false, gate: { type: "auto", pass: { kind: "stage_ok" } },
      inputFiles: [{ from: "stage", stageId: "assets" }] },
    { id: "publish", name: "Review and publish", goal: "Publish after the user agrees", inputs: ["assemble"], toolScope: "read", allowSubAgents: false, gate: { type: "human" },
      requestedOutputs: [{ kind: "publish-post", toolName: "publish_video", owner: "plugin", ownerId: "com.example.video" }] },
  ],
  edges: [{ from: "research", to: "script" }, { from: "research", to: "assets" }, { from: "script", to: "assemble" }, { from: "assets", to: "assemble" }, { from: "assemble", to: "publish" }],
  setupCommands: reportEnvelope.commands,
};

it("shows the model a short schema that still names every field, choice and limit a first proposal can hit", async () => {
  await withTemplateProposal(async ({ propose }) => {
    const registry = proposalRegistry(new WorkflowTemplateStore(join(tmpdir(), "unused-templates.json")));
    const schema = registry.getVisibleTools().find(entry => entry.name === proposalToolName)?.toJsonSchema() as ModelSchema;
    const text = JSON.stringify(schema);
    expect(text).not.toContain("pattern");
    expect(text.length).toBeLessThan(4_600);
    const stage = schema.properties.stages.items; const envelope = stage.properties.envelope;
    expect(schema.required).toEqual(["name", "scope", "stages", "edges"]);
    expect(stage.required).toEqual(["id", "name", "goal", "inputs", "toolScope", "allowSubAgents", "gate"]);
    expect(envelope.required).toEqual(Object.keys(envelope.properties));
    for (const field of ["tools", "network", "mcpGenerationTools", "pluginGenerationTools"]) expect(envelope.properties[field], field).toEqual({ type: "array", maxItems: 0, items: { type: "string" } });
    expect([schema.properties.name.maxLength, stage.properties.name.maxLength, stage.properties.goal.maxLength, schema.properties.stages.maxItems]).toEqual([60, 40, 400, 12]);
    const accepts = new Ajv2020Module.Ajv2020({ strict: false }).compile(schema);
    for (const draft of [reportDraft, reportWithEnvelope, shortsDraft]) {
      expect(accepts(draft), draft.name).toBe(true);
      expect((await propose(draft)).isError, draft.name).toBe(false);
    }
  });
});

it("still refuses at run time what the short schema no longer spells out, and names the field", async () => {
  await withTemplateProposal(async ({ propose }) => {
    const withStage = (change: object) => ({ ...reportDraft, stages: [{ ...reportDraft.stages[0], ...change }, reportDraft.stages[1]] });
    for (const [draft, field] of [
      [{ ...reportDraft, name: "  " }, "name"],
      [withStage({ name: "\t" }), "stages.0.name"],
      [{ ...reportDraft, description: "x".repeat(8193) }, "description"],
      [withStage({ inputFiles: Array.from({ length: 65 }, () => ({ from: "project", paths: ["notes/**"] })) }), "stages.0.inputFiles"],
      [withStage({ outputs: Array.from({ length: 33 }, (_, i) => `out-${i}`) }), "stages.0.outputs"],
    ] as const) {
      const result = await propose(draft);
      expect([result.isError, JSON.parse(result.output)]).toEqual([true, { error: "invalid-input", field }]);
    }
  });
});

it("holds a valid draft with the graph hash and saves nothing before confirmation", async () => {
  await withTemplateProposal(async ({ event, path, store, propose }) => {
    const draft = reportWithEnvelope;
    const result = await propose(draft);
    expect(result.isError).toBe(false);
    const proposal = JSON.parse(result.output);
    const graphHash = graphHashOf(draft);
    expect(proposal).toMatchObject({ status: "pending-confirmation", proposalId: expect.any(String), graphHash });
    expect(await handler(WORK_BOARD.templateProposalGet)(event, proposal.proposalId))
      .toMatchObject({ ok: true, value: { id: proposal.proposalId, graphHash, draft: { ...draft, stages: normalizedReportStages } } });
    expect(await store.list()).toEqual([]);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("saves a new version only through a matching user confirmation", async () => {
  await withTemplateProposal(async ({ event, store, propose }) => {
    const { proposalId, graphHash } = JSON.parse((await propose(reportWithEnvelope)).output);
    const decision = { expectedGraphHash: graphHash, expectedDraftRevision: proposalId };
    const confirmProposal = handler(WORK_BOARD.templateConfirm);
    expect(await confirmTemplateWithGesture(event, proposalId, { ...decision, expectedGraphHash: "a".repeat(64) }))
      .toEqual({ ok: false, error: "stale-draft" });
    expect(await store.list()).toEqual([]);
    expect(await confirmProposal(event, proposalId, decision)).toEqual({ ok: false, error: "user-gesture-required" });
    const token = await captureWorkBoardTestGesture(handler, event, WORK_BOARD.templateConfirm, proposalId, decision);
    const results = await Promise.all([confirmProposal(event, proposalId, decision, token), confirmProposal(event, proposalId, decision, token)]);
    expect(results.filter(result => (result as { ok: boolean }).ok)).toHaveLength(1);
    const [template] = await store.list();
    expect(template).toMatchObject({ currentVersion: 1, name: reportDraft.name });
    expect(await store.getVersion(template.id, 1)).toMatchObject({
      graphHash, version: 1, stages: normalizedReportStages, confirmation: { who: "user", origin: "local-desktop" },
    });
    expect(permissionEvents().filter((entry) => entry.event === "template_confirmed")).toEqual([
      expect.objectContaining({ proposalId, templateId: template.id, version: 1, graphHash, origin: "local-desktop" }),
    ]);
    expect(await handler(WORK_BOARD.templateProposalGet)(event, proposalId)).toEqual({ ok: false, error: "no-draft" });
  });
});

it("passes the live registry to confirmation and returns its mark beside the version", async () => {
  await withTemplateProposal(async ({ event, propose }) => {
    const draft = { ...reportWithEnvelope, stages: [reportWithEnvelope.stages[0], {
      ...reportWithEnvelope.stages[1], envelope: { ...reportEnvelope, mcpReadOnlyTools: ["example_read"] },
    }] };
    const { proposalId, graphHash } = JSON.parse((await propose(draft)).output);
    expect(await confirmTemplateWithGesture(event, proposalId, { expectedGraphHash: graphHash, expectedDraftRevision: proposalId }))
      .toMatchObject({ ok: true, value: {
        version: { graphHash, version: 1 },
        unattended: { ok: false, code: "tool-effect-unknown", tool: { stageId: "review", collection: "mcpReadOnlyTools", name: "example_read" } },
      } });
  });
});

it.each([
  ["network", [{ host: "reports.example" }]],
  ["tools", ["read_file"]],
  ["mcpGenerationTools", [{ name: "media.render", effect: "generate", dataSent: true }]],
  ["pluginGenerationTools", [{ name: "media.render", effect: "generate", dataSent: false }]],
] as const)("refuses a model-drafted %s declaration", async (field, entries) => {
  await withTemplateProposal(async ({ path, propose }) => {
    const stages = [
      reportDraft.stages[0],
      { ...reportWithEnvelope.stages[1], envelope: { ...reportEnvelope, [field]: entries } },
    ];
    const result = await propose({ ...reportWithEnvelope, stages });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ error: "invalid-input", field: `stages.1.envelope.${field}` });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it.each([
  ["prose", "stages.1.inputs.0", { inputs: ["Notes the user picks at run time"] }],
  ["the id of a stage that does not come first", "stages.1.inputs", { inputs: ["later"] }],
] as const)("tells the model what a stage's inputs take when a draft holds %s", async (_label, field, change) => {
  await withTemplateProposal(async ({ propose }) => {
    const result = await propose({ ...reportDraft, stages: [reportDraft.stages[0], { ...reportDraft.stages[1], ...change }] });
    expect(result.isError).toBe(true);
    const expected = t("be_workflowTemplates.stageInputsDescription");
    expect(JSON.parse(result.output)).toEqual({ error: "invalid-input", field, expected });
    const tool = proposalRegistry(new WorkflowTemplateStore(join(tmpdir(), "unused-templates.json"))).getVisibleTools().find(entry => entry.name === proposalToolName);
    expect(tool?.toJsonSchema()).toMatchObject({ properties: { stages: { items: { properties: { inputs: { type: "array", description: expected } } } } } });
  });
});

it("offers the model no stage kind, which the app sets", () => {
  const tool = proposalRegistry(new WorkflowTemplateStore(join(tmpdir(), "unused-templates.json"))).getVisibleTools().find(entry => entry.name === proposalToolName);
  const schema = tool?.toJsonSchema();
  expect(schema).toHaveProperty("properties.stages.items.properties.gate");
  expect(schema).not.toHaveProperty("properties.stages.items.properties.kind");
});

it("still judges a stage kind that a draft brings", async () => {
  await withTemplateProposal(async ({ propose }) => {
    const [first, ...rest] = reportDraft.stages;
    const refused = await propose({ ...reportDraft, stages: [{ ...first, kind: "plan", gate: { type: "auto", pass: { kind: "stage_ok" } } }, ...rest] });
    expect(refused).toMatchObject({ isError: true, output: JSON.stringify({ error: "invalid-input", field: "stages.0.kind" }) });
    const accepted = await propose({ ...reportDraft, stages: [{ ...first, kind: "plan", toolScope: "read", gate: { type: "human" } }, ...rest] });
    expect(accepted.isError).toBe(false);
  });
});

it.each([
  ["stages.0.gate.pass.kind", { ...reportDraft, stages: [{ ...reportDraft.stages[0], gate: { type: "auto", pass: { kind: "unknown" } } }] }],
  ["stages.0.allowSubAgents", { ...reportDraft, stages: [{ ...reportDraft.stages[0], allowSubAgents: undefined }] }],
  ["stages.0.envelope.writePaths", { ...reportDraft, stages: [{ ...reportDraft.stages[0], envelope: {} }] }],
  ["edges.0.to", { ...reportDraft, edges: [{ from: "gather", to: "missing" }] }],
  ["edges", { ...reportDraft, edges: [...reportDraft.edges, { from: "review", to: "gather" }] }],
  ["setupCommands", { ...reportDraft, setupCommands: ["prepare-report"] }],
] as const)("refuses invalid draft field %s without saving", async (field, input) => {
  await withTemplateProposal(async ({ path, propose }) => {
    const result = await propose(input);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toMatchObject({ error: expect.any(String), field });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("refuses a headless proposal with a named reason and no confirmable draft", async () => {
  await withTemplateProposal(async ({ store, path, propose }) => {
    const result = await propose(reportDraft, { headless: true });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ error: "human-confirmation-unavailable" });
    expect(await store.list()).toEqual([]);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("refuses a proposal when the owner is unattended", async () => {
  await withTemplateProposal(async ({ path, propose }) => {
    const result = await runWithEffectGateContext({
      toolName: proposalToolName, headless: false, sessionId: reportSessionId, permissionContext: { start: COMMAND_LINE },
    }, () => propose(reportDraft));
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ error: "human-confirmation-unavailable" });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("refuses a proposal without a host session", async () => {
  await withTemplateProposal(async ({ propose }) => {
    const result = await propose(reportDraft, { sessionId: "" });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ error: "human-confirmation-unavailable" });
  });
});

it("refuses a draft larger than 256 KiB", async () => {
  await withTemplateProposal(async ({ path, propose }) => {
    const setupCommands = Array.from({ length: 33 }, (_, index) => `prepare-${index}-${"x".repeat(8100)}`);
    const result = await propose({ ...reportDraft, setupCommands });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ error: "too-many-entries", field: "draft" });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("evicts the oldest proposal upon exceeding 16 in one session", async () => {
  await withTemplateProposal(async ({ event, path, propose }) => {
    const receipts = [];
    for (let index = 0; index < 17; index++) {
      const result = await propose(reportDraft);
      expect(result.isError).toBe(false);
      receipts.push(JSON.parse(result.output) as { proposalId: string; graphHash: string });
    }
    const [oldest, ...retained] = receipts;
    const get = handler(WORK_BOARD.templateProposalGet);
    expect(await get(event, oldest.proposalId)).toEqual({ ok: false, error: "no-draft" });
    for (const { proposalId } of retained) {
      expect(await get(event, proposalId)).toMatchObject({ ok: true, value: { id: proposalId } });
    }
    expect(await confirmTemplateWithGesture(event, oldest.proposalId, {
      expectedGraphHash: oldest.graphHash, expectedDraftRevision: oldest.proposalId,
    })).toEqual({ ok: false, error: "no-draft" });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("keeps an open proposal confirmable when another session exceeds its cap", async () => {
  await withTemplateProposal(async ({ event, propose }) => {
    const result = await propose(reportDraft);
    expect(result.isError).toBe(false);
    const { proposalId, graphHash } = JSON.parse(result.output);
    for (let index = 0; index < 17; index++) {
      expect((await propose(reportDraft, { sessionId: "another-session" })).isError).toBe(false);
    }
    expect(await confirmTemplateWithGesture(event, proposalId, {
      expectedGraphHash: graphHash, expectedDraftRevision: proposalId,
    })).toMatchObject({ ok: true, value: { version: { version: 1, graphHash } } });
  });
});

it("returns no-draft when confirming a proposal cleared by a restart", async () => {
  await withTemplateProposal(async ({ path, propose }) => {
    const result = await propose(reportDraft);
    expect(result.isError).toBe(false);
    const { proposalId, graphHash } = JSON.parse(result.output);
    const { event } = setup({ workflowTemplateStore: new WorkflowTemplateStore(path) });
    expect(await confirmTemplateWithGesture(event, proposalId, {
      expectedGraphHash: graphHash, expectedDraftRevision: proposalId,
    })).toEqual({ ok: false, error: "no-draft" });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("guards every template handler before reading the store", async () => {
  const { event, store } = setup(); vi.mocked(validateHostRendererSender).mockReturnValue(false);
  for (const channel of [WORK_BOARD.templateList, WORK_BOARD.templateGet, WORK_BOARD.templateProposalGet, WORK_BOARD.templateDraft, WORK_BOARD.templateConfirm, WORK_BOARD.templateArchive, WORK_BOARD.templateAttachSchedule, WORK_BOARD.templateDetachSchedule]) expect(await handler(channel)(event)).toEqual({ ok: false, error: "unauthorized-frame" });
  for (const fn of [store.list, store.get, store.draft, store.confirmDraft, store.archive, store.attachSchedule, store.detachSchedule]) expect(fn).not.toHaveBeenCalled();
});
it("rejects malformed input and renderer supplied hashes or versions", async () => {
  const { event, store } = setup();
  for (const bad of [null, [], {}, { ...graph, graphHash: "a".repeat(64) }, { ...graph, revision: "renderer" }, { ...graph, version: 1 }, { ...graph, stages: [{ ...graph.stages[0], gate: { type: "auto", pass: { kind: "unknown" } } }] }]) expect(await handler(WORK_BOARD.templateDraft)(event, null, bad)).toMatchObject({ ok: false });
  expect(await handler(WORK_BOARD.templateGet)(event, "../bad")).toEqual({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateArchive)(event, 3)).toEqual({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateConfirm)(event, "t", { expectedGraphHash: "bad" }, gesture)).toEqual({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateConfirm)(event, "t", { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision", origin: "tailnet-surface" }, gesture)).toEqual({ ok: false, error: "invalid-input" });
  expect(store.draft).not.toHaveBeenCalled(); expect(store.confirmDraft).not.toHaveBeenCalled();
});
it("requires a fresh local owner gesture for confirmation and accepts a pointer", async () => {
  const { event, store } = setup(); const request = { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision" };
  expect(await handler(WORK_BOARD.templateConfirm)(event, "t", request)).toEqual({ ok: false, error: "user-gesture-required" });
  expect(await handler(WORK_BOARD.templateConfirm)({ ...event, senderFrame: {} }, "t", request, gesture)).toEqual({ ok: false, error: "unauthorized-frame" });
  expect(await handler(WORK_BOARD.templateConfirm)(event, "t", request, gesture)).toEqual({ ok: false, error: "user-gesture-required" });
  expect(store.confirmDraft).not.toHaveBeenCalled();
  expect(await confirmTemplateWithGesture(event, "t", request)).toEqual({
    ok: true, value: { version: { templateId: "t", version: 1 }, unattended: { ok: true } },
  });
  expect(store.confirmDraft).toHaveBeenCalledExactlyOnceWith("t", request, { who: "user", origin: "local-desktop" }, {
    effectOf: expect.any(Function),
    isFixedLocalRead: expect.any(Function),
  });
});
it("broadcasts changed for successful draft, confirmation and archive writes", async () => {
  const { event } = setup();
  await handler(WORK_BOARD.templateDraft)(event, null, graph);
  await confirmTemplateWithGesture(event, "t", { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision" });
  await handler(WORK_BOARD.templateArchive)(event, "t");
  expect(vi.mocked(broadcastToAppWindows).mock.calls.map(c => c[1])).toEqual([WORK_BOARD.templatesChanged, WORK_BOARD.templatesChanged, WORK_BOARD.templatesChanged]);
});

it("archives a template without touching the board or its run records", async () => {
  const touched: PropertyKey[] = [];
  const board = new Proxy({}, { get: (_target, key) => { touched.push(key); return undefined; } });
  const { event, store } = setup({ workBoardStore: board } as unknown as Partial<IpcDeps>);
  touched.length = 0;
  expect(await handler(WORK_BOARD.templateArchive)(event, "t")).toEqual({ ok: true, value: null });
  expect(store.archive).toHaveBeenCalledWith("t");
  expect(touched).toEqual([]);
});

it("hides unauthorized project templates and refuses project drafts", async () => {
  const { event, store } = setup();
  store.get.mockResolvedValueOnce({ template: { id: "t", scope: { kind: "project", projectRoot: "/private" } } } as never);
  expect(await handler(WORK_BOARD.templateGet)(event, "t")).toEqual({ ok: false, error: "template-not-found" });
  expect(await handler(WORK_BOARD.templateDraft)(event, null, { ...graph, scope: { kind: "project", projectRoot: "/private" } })).toEqual({ ok: false, error: "scope-not-authorised" });
  expect(store.draft).not.toHaveBeenCalled();
});

it("revalidates a draft project before confirmation", async () => {
  const { event, store } = setup();
  store.get.mockResolvedValueOnce({ template: { id: "t", scope: { kind: "all" } }, draft: { scope: { kind: "project", projectRoot: "/private" } } } as never);
  expect(await confirmTemplateWithGesture(event, "t", { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision" })).toEqual({ ok: false, error: "scope-not-authorised" });
  expect(store.confirmDraft).not.toHaveBeenCalled();
});

it("refuses a reviewed project that now resolves to a different registered root", async () => {
  const { event, store } = setup();
  store.get.mockResolvedValueOnce({ template: { id: "t", scope: { kind: "all" } }, draft: { scope: { kind: "project", projectRoot: "/old" } } } as never);
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValueOnce({
    authorized: true, project: { projectRoot: "/new", projectName: "Reports" },
  });
  expect(await confirmTemplateWithGesture(event, "t", { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision" }))
    .toEqual({ ok: false, error: "scope-not-authorised" });
  expect(store.confirmDraft).not.toHaveBeenCalled();
});

it("keeps a changed proposal as a draft if the selected project disappears before publication", async () => {
  await withTemplateProposal(async ({ event, store, propose }) => {
    const { proposalId } = JSON.parse((await propose(reportWithEnvelope)).output);
    const proposal = store.getProposal(proposalId);
    const scope = { kind: "project", projectRoot: "/selected" } as const;
    const resolve = vi.mocked(resolveAuthorizedWorkspaceProject);
    const approved = { authorized: true, project: { projectRoot: scope.projectRoot, projectName: "Reports" } };
    resolve.mockReturnValue(approved);
    try {
      const response = await handler(WORK_BOARD.templateDraft)(event, null, { ...proposal.draft, scope });
      expect(response).toMatchObject({ ok: true, value: { draft: { scope } } });
      const [template] = await store.list();
      const { draft } = await store.get(template.id);
      if (!draft) throw new Error("Missing reviewed draft");
      const input = { expectedGraphHash: draft.graphHash, expectedDraftRevision: draft.revision };
      const saveReviewedDraft = store.confirmDraft.bind(store);
      vi.spyOn(store, "confirmDraft").mockImplementationOnce((...args) => {
        resolve.mockReturnValue({ authorized: false, project: null });
        return saveReviewedDraft(...args);
      });
      expect(await confirmTemplateWithGesture(event, template.id, input)).toEqual({ ok: false, error: "scope-not-authorised" });
      expect(await store.get(template.id)).toMatchObject({ draft: { scope }, versions: [] });
      resolve.mockReturnValue(approved);
      expect(await handler(WORK_BOARD.templateConfirm)(event, template.id, input)).toEqual({ ok: false, error: "user-gesture-required" });
      expect(await confirmTemplateWithGesture(event, template.id, input)).toMatchObject({ ok: true });
      expect((await store.get(template.id)).template).toMatchObject({ scope, currentVersion: 1 });
    } finally {
      resolve.mockReturnValue({ authorized: false, project: null });
    }
  });
});

it("requires a local keyboard gesture and owner frame for schedule attachments and rejects remote origin", async () => {
  const { event, store } = setup(); const request = { templateId: "t", version: 1, graphHash: "a".repeat(64), scheduleId: "daily", expectedScope: allScope };
  expect(await handler(WORK_BOARD.templateAttachSchedule)(event, request)).toEqual({ ok: false, error: "user-keyboard-required" });
  expect(await handler(WORK_BOARD.templateAttachSchedule)(event, request, gesture)).toEqual({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateAttachSchedule)(event, { ...request, origin: "tailnet-surface" }, gesture)).toEqual({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateAttachSchedule)({ ...event, senderFrame: {} }, request)).toEqual({ ok: false, error: "unauthorized-frame" });
  expect(store.attachSchedule).not.toHaveBeenCalled();
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, event, request)).toEqual({ ok: true, value: {} });
  expect(store.attachSchedule).toHaveBeenCalledWith({ templateId: "t", version: 1, graphHash: request.graphHash, scheduleId: "daily" }, expect.objectContaining({ origin: "local-desktop", auditId: expect.any(String), decidedAt: expect.any(String) }), allScope, { requireCurrent: true, effects: expect.objectContaining({ effectOf: expect.any(Function) }) });
  expect(await handler(WORK_BOARD.templateAttachSchedule)(event, request)).toEqual({ ok: false, error: "user-keyboard-required" });
  expect(store.attachSchedule).toHaveBeenCalledOnce();
});

it.each(["mouseDown", "mouseUp"])("refuses a schedule attachment authorized only by %s", async (type) => {
  const { event, store } = setup();
  const request = { templateId: "t", version: 1, graphHash: "a".repeat(64), scheduleId: "daily", expectedScope: allScope };
  const attach = handler(WORK_BOARD.templateAttachSchedule);

  event.sender.emit("before-mouse-event", {}, { type });
  expect(await attach(event, request)).toEqual({ ok: false, error: "user-keyboard-required" });

  pressWorkBoardTestKey(event);
  event.sender.emit("before-mouse-event", {}, { type });
  expect(await attach(event, request)).toEqual({ ok: false, error: "user-keyboard-required" });
  expect(store.attachSchedule).not.toHaveBeenCalled();
});

it("revalidates attachment project access and does not write on refusal", async () => {
  const { event, store } = setup(); store.get.mockResolvedValueOnce({ template: { id: "t", currentVersion: 1, scope: { kind: "project", projectRoot: "/private" } } } as never);
  const request = { templateId: "t", version: 1, graphHash: "a".repeat(64), scheduleId: "daily", expectedScope: allScope };
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, event, request)).toEqual({ ok: false, error: "scope-not-authorised" }); expect(store.attachSchedule).not.toHaveBeenCalled();
});

it("requires detach gesture and refuses renderer-supplied host proofs", async () => {
  const { event, store } = setup(); const request = { templateId: "t", version: 1, graphHash: "a".repeat(64), scheduleId: "daily", expectedScope: allScope };
  const forged = { origin: "local-desktop", auditId: "forged", decidedAt: "2026-01-01" };
  expect(await handler(WORK_BOARD.templateAttachSchedule)(event, { ...request, proof: forged }, gesture)).toMatchObject({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateAttachSchedule)(event, request, gesture, forged)).toMatchObject({ ok: false, error: "invalid-input" });
  expect(await handler(WORK_BOARD.templateDetachSchedule)(event, "attachment")).toMatchObject({ ok: false, error: "user-gesture-required" });
  expect(await handler(WORK_BOARD.templateDetachSchedule)({ ...event, senderFrame: {} }, "attachment")).toMatchObject({ ok: false, error: "unauthorized-frame" });
  expect(await handler(WORK_BOARD.templateDetachSchedule)(event, { id: "attachment", proof: forged }, gesture)).toMatchObject({ ok: false, error: "invalid-input" });
  expect(store.detachSchedule).not.toHaveBeenCalled();
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateDetachSchedule, event, "attachment")).toEqual({ ok: true, value: true });
  expect(store.detachSchedule).toHaveBeenCalledWith("attachment", expect.objectContaining({ origin: "local-desktop", auditId: expect.any(String), decidedAt: expect.any(String) }));
});

it("returns the typed confirmation refusal list over IPC", async () => {
  const { WorkflowTemplateError } = await import("../../../work-board/template-graph.js"); const { store, event } = setup(); store.confirmDraft.mockRejectedValueOnce(new WorkflowTemplateError("envelope-refused", "Stage confirmation refused", ["outputs-need-human-gate"]));
  expect(await confirmTemplateWithGesture(event, "t", { expectedGraphHash: "a".repeat(64), expectedDraftRevision: "revision" })).toEqual({ ok: false, error: "envelope-refused", refusals: ["outputs-need-human-gate"] });
});

it("stores the authorized project root instead of its renderer alias", async () => {
  const { resolveAuthorizedWorkspaceProject } = await import("../../../main/project-root-authorization.js");
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValueOnce({ authorized: true, project: { projectRoot: "/project/example", projectName: "Example", isDefault: false } });
  const { store, event } = setup();
  expect(await handler(WORK_BOARD.templateDraft)(event, null, { ...graph, scope: { kind: "project", projectRoot: "/project/example/" } })).toMatchObject({ ok: true });
  expect(store.draft).toHaveBeenCalledWith(null, expect.objectContaining({ scope: { kind: "project", projectRoot: "/project/example" } }));
});

it("returns typed row refusals over IPC without invoking execution or gates", async () => {
  const { WorkflowTemplateError } = await import("../../../work-board/template-graph.js");
  const board = { get: vi.fn(async () => ({ status: "found", itemId: 2, item: { id: 2, templateRunError: "invalid-template-run" } })), update: vi.fn(async () => { throw new WorkflowTemplateError("invalid-template-run"); }) };
  const engine = { runItem: vi.fn(), decidePlan: vi.fn(), projectTemplateRuns: async (items: unknown[]) => items, adoptParkedTemplateRuns: async () => {}, cancelRun: vi.fn(() => { throw new WorkflowTemplateError("invalid-template-run"); }) };
  const { event } = setup({ workBoardStore: board, workBoardEngine: engine } as unknown as Partial<IpcDeps>);
  const { resolveAuthorizedWorkspaceProject } = await import("../../../main/project-root-authorization.js");
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValueOnce({ authorized: true, project: { projectRoot: "/workspace/default", projectName: "default", isDefault: true } })
    .mockReturnValueOnce({ authorized: true, project: { projectRoot: "/workspace/default", projectName: "default", isDefault: true } })
    .mockReturnValueOnce({ authorized: true, project: { projectRoot: "/workspace/default", projectName: "default", isDefault: true } });
  expect(await handler(WORK_BOARD.setProjectScope)(event, "/workspace/default")).toBe(true);
  expect(await handler(WORK_BOARD.get)(event, 2)).toMatchObject({ status: "found", item: { templateRunError: "invalid-template-run" } });
  expect(await handler(WORK_BOARD.update)(event, 2, { title: "Changed" })).toMatchObject({ status: "invalid", reason: "invalid-template-run" });
  expect(await handler(WORK_BOARD.run)(event, 2)).toEqual({ status: "error", reason: "invalid-template-run" });
  const plan = { runId: "run", planHash: "a".repeat(64), decision: "approve" };
  expect(await handler(WORK_BOARD.decidePlan)(event, 2, plan, await captureWorkBoardTestGesture(handler, event, WORK_BOARD.decidePlan, 2, plan))).toEqual({ ok: false, reason: "invalid-template-run" });
  expect(engine.runItem).not.toHaveBeenCalled(); expect(engine.decidePlan).not.toHaveBeenCalled();
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.cancelRun, event, 2)).toEqual({ ok: false, error: "invalid-template-run" });
  // A row whose run file awaits review is refused the same way by run and decide.
  board.get.mockImplementation(async () => ({ status: "found", itemId: 2, item: { id: 2, templateRunError: "template-runs-pending-review" } }));
  expect(await handler(WORK_BOARD.run)(event, 2)).toEqual({ status: "error", reason: "invalid-template-run" });
  expect(await handler(WORK_BOARD.decidePlan)(event, 2, plan, await captureWorkBoardTestGesture(handler, event, WORK_BOARD.decidePlan, 2, plan))).toEqual({ ok: false, reason: "invalid-template-run" });
  expect(engine.runItem).not.toHaveBeenCalled(); expect(engine.decidePlan).not.toHaveBeenCalled();
});

it("passes the resolved authorized project snapshot to attachment storage", async () => {
  const { resolveAuthorizedWorkspaceProject } = await import("../../../main/project-root-authorization.js");
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValue({ authorized: true, project: { projectRoot: "/projects/a", projectName: "A", isDefault: false } });
  const { event, store } = setup(); store.get.mockResolvedValueOnce({ template: { id: "t", currentVersion: 1, scope: { kind: "project", projectRoot: "/projects/a/" } } } as never);
  const request = { templateId: "t", version: 1, graphHash: "a".repeat(64), scheduleId: "daily", expectedScope: { kind: "project", projectRoot: "/projects/a" } };
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, event, request)).toMatchObject({ ok: true });
  expect(store.attachSchedule).toHaveBeenCalledWith({ templateId: "t", version: 1, graphHash: request.graphHash, scheduleId: "daily" }, expect.anything(), request.expectedScope, { requireCurrent: true, effects: expect.objectContaining({ effectOf: expect.any(Function) }) });
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValue({ authorized: false, project: null });
});

it("detaches after project authorization is withdrawn while preserving local decision checks", async () => {
  const { resolveAuthorizedWorkspaceProject } = await import("../../../main/project-root-authorization.js");
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValue({ authorized: false, project: null });
  const { event, store } = setup(); store.get.mockResolvedValue({ template: { id: "t", scope: { kind: "project", projectRoot: "/projects/a" } } } as never);
  expect(await handler(WORK_BOARD.templateDetachSchedule)(event, "attachment")).toEqual({ ok: false, error: "user-gesture-required" });
  expect(await handler(WORK_BOARD.templateDetachSchedule)({ ...event, senderFrame: {} }, "attachment")).toEqual({ ok: false, error: "unauthorized-frame" });
  vi.mocked(validateHostRendererSender).mockReturnValueOnce(false);
  expect(await handler(WORK_BOARD.templateDetachSchedule)(event, "attachment")).toEqual({ ok: false, error: "unauthorized-frame" });
  expect(store.getAttachment).not.toHaveBeenCalled(); expect(store.detachSchedule).not.toHaveBeenCalled();
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateDetachSchedule, event, "attachment")).toEqual({ ok: true, value: true });
  expect(store.get).not.toHaveBeenCalled();
  expect(store.detachSchedule).toHaveBeenCalledWith("attachment", expect.objectContaining({ origin: "local-desktop" }));
});

it("returns the declared read error when a board read throws on a malformed run file", async () => {
  const { WorkflowTemplateError } = await import("../../../work-board/template-graph.js");
  const read = vi.fn(async () => { throw new WorkflowTemplateError("invalid-template-run"); });
  const { event } = setup({ workBoardStore: { get: read, list: read } } as unknown as Partial<IpcDeps>);
  expect(await handler(WORK_BOARD.list)(event)).toEqual({ ok: false, error: "invalid-template-run" });
  expect(await handler(WORK_BOARD.get)(event, 2)).toEqual({ ok: false, error: "invalid-template-run" });
});

async function withScheduleApproval(body: (f: {
  event: ReturnType<typeof setup>["event"];
  templates: WorkflowTemplateStore;
  templatesPath: string;
  routines: RoutinesStore;
  confirm: (id?: string, toolScope?: "all" | "read", scope?: TemplateScope) => Promise<TemplateVersion>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "template-approval-"));
  try {
    const templatesPath = join(dir, "templates.json");
    const templates = new WorkflowTemplateStore(templatesPath);
    const routines = new RoutinesStore(join(dir, "routines.json"));
    routines.bindTemplateAttachments(templates);
    const { event } = setup({ workflowTemplateStore: templates, routinesStore: routines });
    const confirm = async (id?: string, toolScope: "all" | "read" = "read", scope: TemplateScope = allScope) => {
      const { template, draft } = await templates.draft(id ?? null, { ...graph, scope, stages: [{ ...graph.stages[0], toolScope, gate: { type: "human" }, ...(toolScope === "read" && { envelope: emptyStageEnvelope() }) }] });
      if (!draft) throw new Error("Draft was not saved");
      const { version } = await templates.confirmDraft(template.id, { expectedGraphHash: draft.graphHash, expectedDraftRevision: draft.revision }, { who: "user", origin: "local-desktop" }, unknownToolEffects);
      return version;
    };
    await body({ event, templates, templatesPath, routines, confirm });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const newScheduleRequest = (v: { templateId: string; version: number; graphHash: string }) => ({
  templateId: v.templateId, version: v.version, graphHash: v.graphHash, expectedScope: allScope,
  schedule: { at: futureIso(), repeat: { kind: "daily" } },
});

it("attach refuses a version that is not current", () => withScheduleApproval(async f => {
  const v1 = await f.confirm();
  await f.confirm(v1.templateId);
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, newScheduleRequest(v1))).toEqual({ ok: false, error: "not-current-version" });
  expect(f.routines.list()).toEqual([]);
}));

it("attach refuses a changed approval scope before creating the routine", () => withScheduleApproval(async f => {
  const v = await f.confirm();
  const request = { ...newScheduleRequest(v), expectedScope: { kind: "project", projectRoot: "/project/shown" } };
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, request)).toEqual({ ok: false, error: "scope-changed" });
  expect(f.routines.list()).toEqual([]);
  expect(await f.templates.listByTemplate(v.templateId)).toEqual([]);
}));

it("attach refuses a non-read-only version", () => withScheduleApproval(async f => {
  const version = await f.confirm(undefined, "all");
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, newScheduleRequest(version))).toEqual({ ok: false, error: "schedule-requires-read-only" });
  expect(f.routines.list()).toEqual([]);
  expect(await f.templates.listByTemplate(version.templateId)).toEqual([]);
}));

it("attach creates the routine and attachment together, plain panel removal names detach, and explicit detach removes it", () => withScheduleApproval(async f => {
  const version = await f.confirm();
  const request = newScheduleRequest(version);
  expect(await handler(WORK_BOARD.templateAttachSchedule)(f.event, request)).toMatchObject({ ok: false, error: "user-keyboard-required" });
  expect(await handler(WORK_BOARD.templateAttachSchedule)(f.event, { ...request, proof: mintHostDecisionProof("local-desktop") }, gesture)).toMatchObject({ ok: false, error: "invalid-input" });
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, request)).toMatchObject({ ok: true });
  const [routine] = f.routines.list();
  const [attachment] = await f.templates.listByRoutine(routine.id);
  expect(routine).toMatchObject({ execution: "template-run", title: "Template", schedule: request.schedule });
  expect(attachment).toMatchObject({ templateId: version.templateId, version: version.version, graphHash: version.graphHash, approvedScope: allScope });
  expect(await handler(ROUTINES.remove)(f.event, routine.id)).toEqual({ ok: false, error: "detach-template-schedule-first" });
  expect(f.routines.list()).toEqual([routine]);
  expect(await f.templates.listByRoutine(routine.id)).toEqual([attachment]);
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateDetachSchedule, f.event, attachment.id)).toEqual({ ok: true, value: true });
  expect(f.routines.list()).toEqual([]);
  expect(await f.templates.getAttachment(attachment.id)).toMatchObject({ detachedAt: expect.any(String) });
}));

it("when the attachment write fails the handler deletes only the routine it created and returns the original error", () => withScheduleApproval(async f => {
  const version = await f.confirm();
  const request = newScheduleRequest(version);
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, request)).toMatchObject({ ok: true });
  const [existing] = f.routines.list();
  const [attachment] = await f.templates.listByRoutine(existing.id);
  vi.spyOn(f.templates, "attachSchedule").mockRejectedValue(new WorkflowTemplateError("graph-hash-mismatch"));
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, request)).toEqual({ ok: false, error: "graph-hash-mismatch" });
  const { schedule: _schedule, ...pin } = request;
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, { ...pin, scheduleId: existing.id })).toEqual({ ok: false, error: "graph-hash-mismatch" });
  expect(f.routines.list()).toEqual([existing]);
  expect(await f.templates.listByRoutine(existing.id)).toEqual([attachment]);
}));

it("reattaching from project A to B moves the schedule and calendar entry and project B can detach it", () => withScheduleApproval(async f => {
  const { resolveAuthorizedWorkspaceProject } = await import("../../../main/project-root-authorization.js");
  const scopeA = { kind: "project", projectRoot: "/projects/a" } as const;
  const scopeB = { kind: "project", projectRoot: "/projects/b" } as const;
  const authoriseProject = (projectRoot: string) => vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValueOnce({
    authorized: true, project: { projectRoot, projectName: projectRoot, isDefault: false },
  });
  const versionA = await f.confirm(undefined, "read", scopeA);
  const request = { ...newScheduleRequest(versionA), expectedScope: scopeA, changesProjectFiles: true };
  authoriseProject(scopeA.projectRoot);
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, request)).toMatchObject({ ok: true });
  const [routine] = f.routines.list();
  expect(f.routines.changesProjectFiles(routine.id, scopeA.projectRoot)).toBe(true);
  const versionB = await f.confirm(versionA.templateId, "read", scopeB);
  authoriseProject(scopeB.projectRoot);
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, {
    templateId: versionB.templateId, version: versionB.version, graphHash: versionB.graphHash, expectedScope: scopeB, scheduleId: routine.id,
  })).toMatchObject({ ok: true });
  // The switch was for project A. It ends with it.
  expect([scopeA, scopeB].map(({ projectRoot }) => f.routines.changesProjectFiles(routine.id, projectRoot))).toEqual([false, false]);
  const time = Date.parse(request.schedule.at);
  const range = { from: new Date(time - 60_000).toISOString(), to: new Date(time + 60_000).toISOString() };
  const schedulePanel = (projectRoot: string) => handler(ROUTINES.list)(f.event, { projectRoot });
  const calendarPanel = (projectRoot: string) => handler(ROUTINES.listOccurrences)(f.event, { ...range, projectRoot });
  const active = (await f.templates.listByRoutine(routine.id)).find(attachment => attachment.detachedAt === undefined);
  if (!active) throw new Error("Replacement attachment missing");
  const panels = await Promise.all([schedulePanel(scopeA.projectRoot), calendarPanel(scopeA.projectRoot), schedulePanel(scopeB.projectRoot), calendarPanel(scopeB.projectRoot)]);
  expect(panels).toMatchObject([
    { routines: [] }, { ok: true, occurrences: [] },
    { routines: [{ id: routine.id, projectRoot: scopeB.projectRoot, attachmentId: active.id }] },
    { ok: true, occurrences: [{ routineId: routine.id }] },
  ]);
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateDetachSchedule, f.event, active.id)).toEqual({ ok: true, value: true });
  expect(await schedulePanel(scopeB.projectRoot)).toMatchObject({ routines: [] });
  expect(await calendarPanel(scopeB.projectRoot)).toMatchObject({ ok: true, occurrences: [] });
}));

it("unreadable template storage leaves ordinary project lists and calendars available", () => withScheduleApproval(async f => {
  const { resolveAuthorizedWorkspaceProject } = await import("../../../main/project-root-authorization.js");
  const scopeA = { kind: "project", projectRoot: "/projects/a" } as const;
  const projectB = "/projects/b";
  const version = await f.confirm(undefined, "read", scopeA);
  vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValueOnce({
    authorized: true, project: { projectRoot: scopeA.projectRoot, projectName: "A", isDefault: false },
  });
  const request = { ...newScheduleRequest(version), expectedScope: scopeA };
  expect(await invokeWithWorkBoardTestKey(handler, WORK_BOARD.templateAttachSchedule, f.event, request)).toMatchObject({ ok: true });
  const [template] = f.routines.list();
  const ordinary = await f.routines.add({ trigger: "schedule", execution: "notification-only", createdBy: "user",
    notificationTitle: "Reminder", projectRoot: projectB, schedule: request.schedule as { at: string; repeat: { kind: "daily" } } });
  const display = vi.spyOn(f.templates, "listActiveScheduleAttachments");
  await writeFile(f.templatesPath, "{");
  const time = Date.parse(request.schedule.at);
  const range = { from: new Date(time - 60_000).toISOString(), to: new Date(time + 60_000).toISOString() };
  try {
    await expect(handler(ROUTINES.list)(f.event, { projectRoot: projectB })).resolves.toMatchObject({ routines: [{ id: ordinary.id }] });
    await expect(handler(ROUTINES.listOccurrences)(f.event, { ...range, projectRoot: projectB })).resolves.toMatchObject({ ok: true, occurrences: [{ routineId: ordinary.id }] });
    expect(display).not.toHaveBeenCalled();
    await expect(handler(ROUTINES.list)(f.event, { projectRoot: scopeA.projectRoot })).resolves.toMatchObject({
      routines: [{ id: template.id, templateAttention: "attachment-unavailable" }],
    });
    await expect(handler(ROUTINES.listOccurrences)(f.event, { ...range, projectRoot: scopeA.projectRoot })).resolves.toMatchObject({
      ok: true, occurrences: [{ routineId: template.id }],
    });
    await expect(f.routines.remove(template.id)).rejects.toThrow("invalid-template-file");
    expect(f.routines.list().map(routine => routine.id)).toContain(template.id);
  } finally {
    display.mockRestore();
  }
}));

it("takes a field that the schema leaves out through call_tool as on a direct call, once the model has read the definition", async () => {
  const draft = { ...reportDraft, scope: { kind: "project", projectRoot: "/project/example" } };
  const answer = (through: boolean) => withTemplateProposal(async ({ store }) => {
    vi.mocked(resolveAuthorizedWorkspaceProject).mockReturnValue({ authorized: true, project: { projectRoot: "/project/example" } } as ReturnType<typeof resolveAuthorizedWorkspaceProject>);
    const propose = vi.spyOn(store, "propose");
    const registry = new ToolRegistry();
    registry.register(createToolSearchTool());
    registry.register(createCallTool());
    const tool = createWorkflowTemplateProposeTool(store);
    expect(toolInputErrors(tool.toJsonSchema(), draft)).not.toEqual([]);
    registry.register(tool);
    const rounds = [toolRound("look", "tool_search", { query: proposalToolName }),
      through ? toolRound("draft", "call_tool", { name: proposalToolName, arguments: draft }) : toolRound("draft", proposalToolName, draft), said("done")];
    patchLoopProvider({ vendor: "openai", async *streamTurn() { yield* rounds.shift() ?? []; } });
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry: registry }));
    await loop.runTurn("go", {}, undefined, userKeyboardTurn());
    const row = loop.getHistory().getMessages().find((message) => message.role === "tool_result" && message.toolUseId === "draft");
    return { failed: row?.role === "tool_result" && row.isError === true, content: String(row?.content).replace(/"proposalId":"[^"]*"/, ""), drafts: propose.mock.calls.map(([, taken]) => taken) };
  });
  const direct = await answer(false);
  expect(direct).toMatchObject({ failed: false, content: expect.stringContaining("pending-confirmation"), drafts: [{ scope: draft.scope }] });
  expect(direct.content).not.toContain(draft.scope.projectRoot);
  expect(await answer(true)).toEqual(direct);
});
