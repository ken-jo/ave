import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRationaleHostRuntime } from "../../__tests__/support/rationale-host-runtime.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { toolUseAnswer } from "../../__tests__/support/standing-answer.js";
import { t } from "../../i18n/index.js";
import { clearWrappedMcpServers, markMcpServerWrapped, setPluginWorkerConfinementRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import type { Tool } from "../base.js";
import { authorizeToolInvocation, type AuthorizationStageContext } from "../invocation-authorization.js";
import type { InvocationRunnerServices } from "../invocation-services.js";
import { userPermissionContext } from "./tool-context-fixture.js";
import { answeredApprovalDecision, answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";

withSourceHostResources();


let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ave-authorization-pipeline-")); });
afterEach(async () => { await cleanupTmpDir(directory); });

function fixture(options: {
  category?: Tool["category"];
  source?: Tool["source"];
  prefix?: string;
  headless?: boolean;
  otherPrincipal?: boolean;
  mcpReadOnlyHint?: boolean;
  mcpServerId?: string;
  mode?: "strict" | "auto" | "allow";
  manualRerun?: boolean;
} = {}) {
  const manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode(options.mode ?? "allow");
  const requestAndWait = answeringRequestAndWait<{ id: string }>(() => ({ choice: "deny-once" }));
  const memorySkip = vi.fn(async () => null);
  const allowsPolicyTransition = vi.fn(() => false);
  const tool: Tool = {
    name: "inspect_resource", description: "Inspect a resource", version: "1.0.0",
    category: options.category ?? "read", source: options.source ?? "builtin",
    mcpReadOnlyHint: options.mcpReadOnlyHint, mcpServerId: options.mcpServerId,
    execute: vi.fn(), toJsonSchema: () => ({}), isReadOnly: () => true,
  };
  const context: AuthorizationStageContext = {
    services: {
      permissionManager: manager,
      approvalGate: { requestAndWait, allowsPolicyTransition },
      tryUserApprovalMemorySkip: memorySkip,
    } as unknown as InvocationRunnerServices,
    tool, toolUse: { id: "inspect", name: tool.name, input: {} },
    source: tool.source, trust: "high", invocationCategory: tool.category,
    approvalReasonPrefix: options.prefix, overlayTriggerOrigin: undefined,
    hostShellRequiresExplicitApproval: options.category === "shell",
    answerUses: options.category === "shell" ? ["shell-permit", "shell-policy"] : [],
    hostShellExecutionPlan: undefined, hostShellExecutionPlanAudit: undefined, commandRoute: undefined,
    hostShellPathPolicyRelaxations: undefined, hostShellExecutionPermitBinding: undefined,
    hostShellAnswer: undefined, finalInput: {},
    invocationAllowedScope: { directories: [directory] }, sensitivePathPattern: null,
    invocationPermissionContext: userPermissionContext({ headless: options.headless, manualRerun: options.manualRerun, otherPrincipal: options.otherPrincipal }),
    evaluationContext: {} as AuthorizationStageContext["evaluationContext"], callbacks: undefined,
    meta: { groupId: "pipeline", toolUseId: "inspect", displayOrder: 0 }, approvalPurpose: undefined, auditInput: {}, abortSignal: undefined,
    rationaleResumeContext: undefined, rationaleBatchContext: undefined,
    targetFilePath: undefined, canonicalTargets: [], approvalCacheKey: undefined,
    executionCwd: directory, auditCurrentToolCall: vi.fn(), auditCancelledToolCall: vi.fn(), auditCurrentPermissionAsk: vi.fn(),
    withHostShellExecutionPlan: (result) => result,
    abortDeps: vi.fn(), returnRationaleResumeBlock: vi.fn(), sessionId: "pipeline", startTime: Date.now(),
    permissionResult: undefined, resolvedPluginOperation: undefined, pluginOperationPrincipal: undefined, linkedTargets: [],
  };
  return { manager, context, requestAndWait, memorySkip, allowsPolicyTransition };
}

describe("invocation permission pipeline orchestration", () => {
  it.each(["strict", "auto", "allow"] as const)("keeps another principal's read once-only in %s", async (mode) => {
    const { context, manager, requestAndWait, memorySkip } = fixture({ mode, prefix: "Another principal:" });
    const review = vi.spyOn(manager, "dispatchReviewer");
    const result = await authorizeToolInvocation(context);
    expect(result).toMatchObject({ is_error: true });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait.mock.calls[0]?.[0]).toMatchObject({
      allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false,
    });
    expect(memorySkip).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
  });

  it("denies another principal's headless read without reviewing", async () => {
    const { context, manager, requestAndWait } = fixture({ mode: "auto", prefix: "Another principal:", headless: true });
    const review = vi.spyOn(manager, "dispatchReviewer");
    const result = await authorizeToolInvocation(context);
    expect(result).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
  });

  it("routes an actual other-principal action through the floor before allow rules", async () => {
    const { context, manager, requestAndWait } = fixture({ otherPrincipal: true });
    manager.setRules([{ pattern: "inspect_resource", action: "allow" }]);
    await authorizeToolInvocation(context);
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait.mock.calls[0]?.[0]).toMatchObject({ forceExplicit: true });
  });

  it("allows read-only protocol metadata in strict mode", async () => {
    const { context, requestAndWait } = fixture({ mode: "strict", source: "mcp", mcpReadOnlyHint: true });
    const result = await authorizeToolInvocation(context);
    expect(result).toMatchObject({ outcome: "authorized", permissionResult: { decision: "allow", reasonCode: "read-only-tool" } });
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it.each([
    { wrapped: "local-notes", extensionIsolation: false, isolated: true },
    { wrapped: "local-notes", extensionIsolation: true, isolated: true },
    { wrapped: "other-server", extensionIsolation: false, isolated: undefined },
    { wrapped: "other-server", extensionIsolation: true, isolated: undefined },
  ])("tells the card about an isolated server (%o)", async ({ wrapped, extensionIsolation, isolated }) => {
    setPluginWorkerConfinementRequestedAtBoot(extensionIsolation);
    try {
      const { context, requestAndWait } = fixture({ category: "write", mode: "strict", source: "mcp", mcpServerId: "local-notes" });
      await authorizeToolInvocation(context);
      const unmarked = requestAndWait.mock.calls[0]?.[0] as { mcpServerIsolated?: true };
      expect(unmarked.mcpServerIsolated).toBeUndefined();
      markMcpServerWrapped(wrapped);
      await authorizeToolInvocation(context);
      const marked = requestAndWait.mock.calls[1]?.[0] as { mcpServerIsolated?: true };
      expect(marked.mcpServerIsolated).toBe(isolated);
    } finally { clearWrappedMcpServers(); setPluginWorkerConfinementRequestedAtBoot(false); }
  });

  it("uses the central allow result for an ordinary host shell", async () => {
    const { context, requestAndWait } = fixture({ category: "shell", mode: "allow" });
    const result = await authorizeToolInvocation(context);
    expect(result).toMatchObject({ outcome: "authorized", permissionResult: { decision: "allow" } });
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it("rejects a card answer after permission policy changes", async () => {
    const { context, manager, requestAndWait, allowsPolicyTransition } = fixture({ category: "write", mode: "strict" });
    context.finalInput = Object.freeze({ path: join(directory, "resource.txt"), content: "unchanged input" });
    requestAndWait.mockImplementation(async (request) => {
      manager.setRules([{ pattern: context.toolUse.name, action: "deny" }]);
      return answeredApprovalDecision(
        { requestId: request.id, choice: "allow-once" }, "desk", context.toolUse.name, context.toolUse.id,
      );
    });
    const result = await authorizeToolInvocation(context);
    expect(result).toMatchObject({ is_error: true, content: expect.stringContaining("Permission policy changed") });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(allowsPolicyTransition).toHaveBeenCalledOnce();
    expect(context.tool.execute).not.toHaveBeenCalled();
    expect(context.finalInput).toEqual({ path: join(directory, "resource.txt"), content: "unchanged input" });
  });

  it.runIf(process.platform === "win32")("records a rule denial when a sealed target becomes a share during approval", async () => {
    const { context, requestAndWait } = fixture({ category: "write", mode: "strict" });
    const reason = t("be_executor.fileTargetUnverified");
    requestAndWait.mockImplementation(async (request) => {
      context.assertFileTargetsUnchanged = () => {
        throw Object.assign(new Error("Network share path"), { code: "ENETWORKSHAREPATH" });
      };
      return answeredApprovalDecision(
        { requestId: request.id, choice: "allow-once" }, "desk", context.toolUse.name, context.toolUse.id,
      );
    });

    const result = await authorizeToolInvocation(context);

    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ is_error: true, content: expect.stringContaining(reason) });
    expect(vi.mocked(context.auditCurrentToolCall).mock.calls.at(-1)?.[8]).toEqual({
      decision: "deny", provenance: RULE_PROVENANCE, reason,
    });
  });

  it("carries an exact directory authorization without a second policy check or card", async () => {
    const { context, manager, requestAndWait, memorySkip } = fixture({ category: "write", mode: "strict" });
    const permission = { decision: "allow" as const, reason: "user approved the exact outside write", provenance: RULE_PROVENANCE };
    const answer = toolUseAnswer(context.toolUse.id);
    context.directoryAuthorization = { permission, humanApproved: answer };
    const check = vi.spyOn(manager, "checkDetailed");
    const result = await authorizeToolInvocation(context);
    expect(result).toMatchObject({ outcome: "authorized", permissionResult: permission });
    expect("humanApproved" in result && result.humanApproved).toBe(answer);
    expect(check).not.toHaveBeenCalled();
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(memorySkip).not.toHaveBeenCalled();
    expect(context.finalInput).toEqual({});
  });

  it("refuses to use directory authorization for a sealed rationale resume", async () => {
    const { context, requestAndWait } = fixture({ category: "write", mode: "strict" });
    context.directoryAuthorization = { permission: { decision: "allow", reason: "approved exact write", provenance: RULE_PROVENANCE }, humanApproved: toolUseAnswer(context.toolUse.id) };
    context.rationaleResumeContext = {} as NonNullable<typeof context.rationaleResumeContext>;
    const blocked = { tool_use_id: "inspect", content: "resume blocked", is_error: true, durationMs: 0 };
    const refuseResume = vi.fn(async () => blocked);
    context.returnRationaleResumeBlock = refuseResume;
    expect(await authorizeToolInvocation(context)).toBe(blocked);
    expect(refuseResume).toHaveBeenCalledOnce();
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it.each([false, true])("checks approval memory for an anchored write unless it is a manual rerun (manual rerun: %s)", async (manualRerun) => {
    const { context, requestAndWait, memorySkip } = fixture({ category: "write", mode: "strict", manualRerun });
    context.finalInput = { path: join(directory, "resource.txt"), content: "requested content" };
    context.rationaleBatchContext = {
      runtime: createRationaleHostRuntime().runtime,
      batchId: "pipeline-batch",
      originalToolUseIds: [context.toolUse.id],
      completedToolUseIds: [],
    };
    await authorizeToolInvocation(context);
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(memorySkip).toHaveBeenCalledTimes(manualRerun ? 0 : 1);
  });
});
