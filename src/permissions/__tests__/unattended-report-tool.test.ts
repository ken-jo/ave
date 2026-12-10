import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { STAGE_REPORT_FAILURE_TOOL } from "../../shared/workflow-template-types.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createStageReportFailureTool } from "../../tools/stage-report-failure.js";
import { ReadFileTool } from "../../tools/file-tools.js";
import type { PermissionDecisionRequest } from "../decision-pipeline.js";
import { PermissionManager } from "../permission-manager.js";
import { createToolEffectResolver } from "../tool-effect-evidence.js";
import { endUnattendedStage, registerUnattendedStage, type UnattendedStageEntry } from "../unattended-lane-registry.js";
import { decideUnattended } from "../unattended-lane.js";

withSourceHostResources();

const root = realpathSync.native(mkdtempSync(resolve(tmpdir(), "ave-report-tool-")));
const workspaceRoot = resolve(root, "stage-workspace");
mkdirSync(workspaceRoot);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const envelope: UnattendedStageEntry["envelope"] = {
  tools: ["read_file", "note_write", STAGE_REPORT_FAILURE_TOOL], writePaths: [], readRoots: [], network: [], commands: [],
  mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 4, minutes: 5, costUsd: 0 },
};
const readOnlyEntry: UnattendedStageEntry = { runKey: "run", stageId: "stage", workspaceRoot, envelope, readOnly: true, isolation: { proven: false } };
const isolatedEntry: UnattendedStageEntry = { runKey: "run", stageId: "stage", workspaceRoot, envelope, isolation: { proven: true } };
const report = (entry: UnattendedStageEntry): PermissionDecisionRequest => ({
  mode: "default", headless: true, unattended: entry, unattendedEffect: "safe",
  tool: { name: STAGE_REPORT_FAILURE_TOOL, kind: "write", source: "builtin" }, paths: [],
});

describe("the host run-failure report tool in the unattended lane", () => {
  it("is allowed on the read-only route and on the isolated route", () => {
    expect(decideUnattended(report(readOnlyEntry))).toMatchObject({ outcome: "allow", reasonCode: "unattended-envelope" });
    expect(decideUnattended(report(isolatedEntry))).toMatchObject({ outcome: "allow", reasonCode: "unattended-envelope" });
  });

  it("is matched by identity: another non-read tool on a read-only version is still denied", () => {
    const other = { ...report(readOnlyEntry), tool: { name: "note_write", kind: "write" as const, source: "builtin" as const } };
    expect(decideUnattended(other)).toMatchObject({ outcome: "deny", reasonCode: "outside-envelope" });
    const plugin = { ...report(readOnlyEntry), tool: { name: STAGE_REPORT_FAILURE_TOOL, kind: "write" as const, source: "plugin" as const } };
    expect(decideUnattended(plugin)).toMatchObject({ outcome: "deny", reasonCode: "outside-envelope" });
  });

  it("still needs the envelope entry, safe evidence, no paths and no connection", () => {
    const missing = { ...readOnlyEntry, envelope: { ...envelope, tools: ["read_file"] } };
    expect(decideUnattended(report(missing)).reasonCode).toBe("outside-envelope");
    expect(decideUnattended({ ...report(readOnlyEntry), unattendedEffect: "unknown" }).reasonCode).toBe("outside-envelope");
    const path = resolve(workspaceRoot, "x.txt");
    expect(decideUnattended({ ...report(readOnlyEntry), paths: [{ canonical: path, lexical: path, runtimePath: path, effect: "write" }] }).reasonCode)
      .toBe("outside-envelope");
    expect(decideUnattended({ ...report(isolatedEntry), unattendedNetwork: { host: "example.com", port: 443, sandboxed: true } }).reasonCode)
      .toBe("outside-envelope");
  });

  it("keeps the earlier lane checks first", () => {
    expect(decideUnattended({ ...report(readOnlyEntry), floor: { code: "protected-path", reason: "floor" } }).reasonCode).toBe("forbidden-unattended");
    expect(decideUnattended({ ...report(readOnlyEntry), rules: { ask: "ask rule" } }).reasonCode).toBe("rule-ask");
    expect(decideUnattended(report({ ...isolatedEntry, isolation: { proven: false } })).reasonCode).toBe("isolation-unproven");
  });

  it("passes the permission manager on a read-only stage while another write tool is denied", () => {
    const registry = new ToolRegistry();
    registry.register(new ReadFileTool());
    registry.register(createStageReportFailureTool());
    registry.register(createDynamicTool({
      name: "note_write", description: "note", source: "builtin", category: "write", unattendedEffect: "safe",
      jsonSchema: { type: "object" }, execute: async () => ({ output: "unexpected", isError: false }),
    }));
    const manager = new PermissionManager();
    manager.setUnattendedToolEffectResolver(createToolEffectResolver(registry));
    const sessionId = "report-read-only-stage";
    registerUnattendedStage(sessionId, readOnlyEntry);
    try {
      expect(manager.checkDetailed(STAGE_REPORT_FAILURE_TOOL, "builtin", "write", undefined, { sessionId }))
        .toMatchObject({ decision: "allow", reasonCode: "unattended-envelope" });
      expect(manager.checkDetailed("note_write", "builtin", "write", undefined, { sessionId }))
        .toMatchObject({ decision: "deny", reasonCode: "outside-envelope" });
    } finally {
      endUnattendedStage(sessionId);
    }
  });
});

describe("the bound stage copy", () => {
  it("refuses input the run file would refuse, without recording it", async () => {
    const reports: unknown[] = [];
    const tool = createStageReportFailureTool(report => { reports.push(report); return true; });
    for (const input of [{ what: "bad\0byte" }, { what: "ok", evidence: "bad\0byte" }, { what: "  " }, { what: "x".repeat(501) }, { what: "ok", other: 1 }]) {
      await expect(tool.execute(input, {} as never)).resolves.toMatchObject({ isError: true });
    }
    expect(reports).toEqual([]);
    await expect(tool.execute({ what: " missing input ", evidence: " not found " }, {} as never)).resolves.toMatchObject({ isError: false });
    expect(reports).toEqual([{ what: "missing input", evidence: "not found" }]);
  });
});

describe("the host run-failure report tool outside unattended stages", () => {
  it("is hidden from every model listing and refuses every call from the main registry", async () => {
    const registry = new ToolRegistry();
    registry.register(createStageReportFailureTool());
    expect(registry.getModelVisibleTools().map(tool => tool.name)).not.toContain(STAGE_REPORT_FAILURE_TOOL);
    const tool = registry.findByName(STAGE_REPORT_FAILURE_TOOL);
    expect(tool?.modelVisible).toBe(false);
    await expect(tool?.execute({ what: "missing file" }, {} as never)).resolves.toMatchObject({ isError: true });
  });

  it("gets no unattended allowance in an interactive chat: the ordinary tree asks for it like any write", () => {
    const manager = new PermissionManager();
    const decision = manager.checkDetailed(STAGE_REPORT_FAILURE_TOOL, "builtin", "write", undefined, { sessionId: "chat" });
    expect(decision.decision).not.toBe("allow");
    expect(decision.reasonCode).not.toBe("unattended-envelope");
  });
});
