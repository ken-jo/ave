import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { requiredValue } from "../../__tests__/support/required-value.js";
import { unknownToolEffects } from "../../__tests__/support/tool-effect-resolver.js";
import { WorkflowTemplateStore } from "../../main/workflow-template-store.js";
import { STAGE_REPORT_FAILURE_TOOL, type WorkflowTemplateDraftInput } from "../../shared/workflow-template-types.js";
import { canonicalTemplateGraph, graphHashOf, qualifyUnattended, validateStageForConfirm } from "../template-graph.js";
import { emptyStageEnvelope } from "../workflow/__tests__/stage-fixtures.js";

const draft = (): WorkflowTemplateDraftInput => ({
  name: "Nightly read", scope: { kind: "all" },
  stages: [
    { id: "read", name: "Read", goal: "Read and summarise", inputs: [], toolScope: "read", gate: { type: "auto", pass: { kind: "stage_ok" } }, allowSubAgents: false,
      envelope: { ...emptyStageEnvelope(), tools: ["read_file"] } },
    { id: "write", name: "Write", goal: "Write the summary", inputs: ["read"], toolScope: "all", gate: { type: "auto", pass: { kind: "stage_ok" } }, allowSubAgents: false,
      envelope: emptyStageEnvelope() },
    { id: "open", name: "Open", goal: "No envelope", inputs: [], toolScope: "read", gate: { type: "human" }, allowSubAgents: false },
  ],
  edges: [{ from: "read", to: "write" }],
});

it("adds the report tool to every stage envelope, inside the graph hash, without the author listing it", () => {
  const graph = canonicalTemplateGraph(draft());
  const byId = new Map(graph.stages.map(stage => [stage.id, stage]));
  expect(byId.get("read")?.envelope?.tools).toEqual(["read_file", STAGE_REPORT_FAILURE_TOOL]);
  expect(byId.get("write")?.envelope?.tools).toEqual([STAGE_REPORT_FAILURE_TOOL]);
  expect(byId.get("open")?.envelope).toBeUndefined();
  const listed = draft();
  requiredValue(listed.stages[0].envelope).tools.push(STAGE_REPORT_FAILURE_TOOL);
  expect(graphHashOf(listed)).toBe(graphHashOf(draft()));
});

it("does not refuse a read-scope stage for it, and an all-read-only version still qualifies without an effect resolver", () => {
  const graph = canonicalTemplateGraph({ ...draft(), stages: [draft().stages[0]], edges: [] });
  expect(validateStageForConfirm(graph.stages[0], graph)).toEqual([]);
  expect(qualifyUnattended({ ...graph, stages: [{ ...graph.stages[0], envelope: { ...requiredValue(graph.stages[0].envelope), tools: [STAGE_REPORT_FAILURE_TOOL] } }] }, null))
    .toEqual({ ok: true });
});

it("is in the confirmed version, matching its stored graph hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "templates-report-"));
  try {
    const store = new WorkflowTemplateStore(join(dir, "templates.json"));
    const record = await store.draft(null, draft());
    const { version } = await store.confirmDraft(record.template.id, {
      expectedGraphHash: requiredValue(record.draft).graphHash, expectedDraftRevision: requiredValue(record.draft).revision,
    }, { who: "user", origin: "local-desktop" }, unknownToolEffects);
    for (const stage of version.stages.filter(stage => stage.envelope)) expect(stage.envelope?.tools).toContain(STAGE_REPORT_FAILURE_TOOL);
    expect(graphHashOf(version)).toBe(version.graphHash);
    const reread = await new WorkflowTemplateStore(join(dir, "templates.json")).get(record.template.id);
    expect(reread.versions[0]).toEqual(version);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("lets an author list exactly 255 tools beside the host entry, through normalize and re-normalize", () => {
  const authored = Array.from({ length: 255 }, (_, index) => `tool_${String(index).padStart(3, "0")}`);
  const withTools = (tools: string[]): WorkflowTemplateDraftInput => ({
    ...draft(), stages: [{ ...draft().stages[1], inputs: [], envelope: { ...emptyStageEnvelope(), tools } }], edges: [],
  });
  const once = canonicalTemplateGraph(withTools(authored));
  expect(once.stages[0].envelope?.tools).toHaveLength(256);
  const twice = canonicalTemplateGraph(once);
  expect(twice.stages[0].envelope?.tools).toEqual(once.stages[0].envelope?.tools);
  expect(() => canonicalTemplateGraph(withTools([...authored, "tool_extra"]))).toThrow(expect.objectContaining({ code: "too-many-entries" }));
});
