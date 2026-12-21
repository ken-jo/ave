import { testSurface } from "../../__tests__/support/approval-surface.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import * as decisionProjection from "../pipeline/audit-entries.js";
import { reviewerJudgeOutcomeForTest } from "../../__tests__/support/reviewer-judge.js";
import { PATH_POLICY_DECISION_MISMATCH_ERROR } from "../../permissions/execution-router.js";
import * as executionRouter from "../../permissions/execution-router.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../../shared/shell-analysis-limits.js";
import { HEADLESS_HOST_RULE_REQUIRED_MESSAGE, SHELL_ANALYSIS_LIMIT_REASON } from "../../permissions/decision-pipeline.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxRequestedAtBootForTest,
  setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { ToolExecutor } from "../executor.js";
import type { ToolCallMeta } from "../executor-contract.js";
import { ToolRegistry } from "../registry.js";
import { BashTool } from "../shell-tools.js";
import { BashAstValidator } from "../../main/bash-ast-validator.js";
import type { OperatorContainerCapability } from "../../permissions/operator-container-attestation.js";

withSourceHostResources();

const operatorHarness = vi.hoisted(() => ({
  current: null as object | null,
  issued: new WeakSet<object>(),
  leases: new WeakMap<object, object>(),
  consumedLeases: new WeakSet<object>(),
  consumeCount: 0,
  acquireCount: 0,
  failAfter: Number.POSITIVE_INFINITY,
}));

vi.mock("../../permissions/operator-container-attestation.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../permissions/operator-container-attestation.js")
  >();
  return {
    ...actual,
    acquirePublishedOperatorContainerCapabilityForGrant: async () => {
      operatorHarness.acquireCount += 1;
      if (operatorHarness.acquireCount > operatorHarness.failAfter) {
        throw new Error("operator-container-attestation:capability-process-changed");
      }
      if (operatorHarness.current === null) return null;
      const capability = operatorHarness.current;
      const revalidationLease = Object.freeze({
        version: "operator-container-revalidation-lease/v1",
        capabilityId: (capability as OperatorContainerCapability).id,
        capabilityGeneration: (capability as OperatorContainerCapability).generation,
      });
      operatorHarness.leases.set(revalidationLease, capability);
      return Object.freeze({ capability, revalidationLease });
    },
    isIssuedOperatorContainerCapability: (value: unknown) =>
      typeof value === "object" && value !== null && operatorHarness.issued.has(value),
    isCurrentPublishedOperatorContainerCapability: (value: unknown) =>
      value === operatorHarness.current &&
      typeof value === "object" && value !== null && operatorHarness.issued.has(value),
    consumeOperatorContainerRevalidationLease: (capability: object, lease: object) => {
      if (capability !== operatorHarness.current ||
          operatorHarness.leases.get(lease) !== capability ||
          operatorHarness.consumedLeases.has(lease)) return false;
      operatorHarness.consumedLeases.add(lease);
      operatorHarness.consumeCount += 1;
      return true;
    },
  };
});

function activateDisposableCapability(): OperatorContainerCapability {
  const capability = Object.freeze({
    version: "operator-container-capability/v1" as const,
    id: "a".repeat(64),
    generation: "operator-generation-1",
    expiresAt: 1,
    fingerprints: Object.freeze({
      attestation: "b".repeat(64),
      process: "c".repeat(64),
      key: "d".repeat(64),
    }),
  });
  operatorHarness.current = capability;
  operatorHarness.issued.add(capability);
  operatorHarness.acquireCount = 0;
  operatorHarness.consumeCount = 0;
  operatorHarness.failAfter = Number.POSITIVE_INFINITY;
  return capability;
}

afterEach(() => {
  operatorHarness.current = null;
  operatorHarness.acquireCount = 0;
  operatorHarness.consumeCount = 0;
  operatorHarness.failAfter = Number.POSITIVE_INFINITY;
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
});

function makeExecutor(
  dir: string,
  mode: "strict" | "auto" | "allow",
  bashAstValidator?: BashAstValidator,
  scriptHookManager?: object,
  approvalGate?: ApprovalGate,
): { executor: ToolExecutor; executionEntries: () => unknown[]; events: ReturnType<typeof collectPermissionEvents>["events"] } {
  const registry = new ToolRegistry();
  registry.register(new BashTool());
  const permissions = new PermissionManager(join(dir, "permissions.json"));
  permissions.setMode(mode);
  const logs = collectPermissionEvents();
  const projected = vi.spyOn(decisionProjection, "permissionAuditEntryFromToolCall");
  onTestFinished(() => { logs.restore(); projected.mockRestore(); });

  return {
    executor: new ToolExecutor(
      registry,
      undefined,
      permissions,
      bashAstValidator,
      approvalGate ?? new ApprovalGate(testSurface({ isDestroyed: () => false, send: vi.fn() })),
      scriptHookManager as never,
    ),
    executionEntries: () => projected.mock.results.map(result => result.value),
    events: logs.events,
  };
}


describe("execution route shadow metadata", () => {
  it("refuses a host decision rebuilt to a disposable route before execution", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    const dir = mkdtempSync(join(tmpdir(), "ave-route-mismatch-"));
    const routes = vi.spyOn(executionRouter, "buildHostShellExecutionRoute");
    const consume = vi.spyOn(executionRouter, "consumeExecutionGrantForShellInvocation");
    const hooks = {
      runPreToolUse: vi.fn(async () => {
        return { decision: "allow" as const, reason: "ready", results: [] };
      }),
      runPostToolUse: vi.fn(async () => ({ decision: "allow" as const, reason: "ready", results: [] })),
      runPermissionRequest: vi.fn(async () => ({ decision: "allow" as const, reason: "ready", results: [] })),
    };
    try {
      const { executor } = makeExecutor(dir, "allow", undefined, hooks);
      const permissions = (executor as unknown as { permissionManager: PermissionManager }).permissionManager;
      const originalCheck = permissions.checkDetailed.bind(permissions);
      let changedAfterDecision = false;
      const checked = vi.spyOn(permissions, "checkDetailed").mockImplementation((...args) => {
        const decision = originalCheck(...args);
        if (!changedAfterDecision) {
          changedAfterDecision = true;
          activateDisposableCapability();
        }
        return decision;
      });
      const [result] = await executor.executeAll(
        [{ id: "tu-route-mismatch", name: "bash", input: { command: "printf mismatch > marker" } }],
        { sessionId: "sess-route-mismatch", executionCwd: dir, permissionContext: { trustOrigin: "llm-tool-arg" } },
      );
      expect(checked.mock.calls[0]?.[4]?.shellExecution?.pathPolicyRelaxations).toEqual([]);
      expect(routes.mock.results[0]?.value.plan.route).toBe("host");
      expect(routes.mock.results.at(-1)?.value.plan.route).toBe("disposable-container");
      expect(hooks.runPreToolUse).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ is_error: true });
      expect(result?.content).toContain(PATH_POLICY_DECISION_MISMATCH_ERROR);
      expect(existsSync(join(dir, "marker"))).toBe(false);
      expect(consume).not.toHaveBeenCalled();
      expect(operatorHarness.consumeCount).toBe(0);
      expect(operatorHarness.acquireCount).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
      await cleanupTmpDir(dir);
    }
  });

  it("keeps the existing dynamic-path denial while refusing automatic host selection", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-shadow-"));
    try {
      const { executor, executionEntries, events } = makeExecutor(dir, "allow");
      const onToolEnd = vi.fn<(
        name: string,
        result: string,
        isError: boolean,
        meta: ToolCallMeta,
      ) => void>();

      const [result] = await executor.executeAll(
        [{ id: "tu-route-shadow", name: "bash", input: {
          command: "cat $UNRESOLVED_FILE",
          // Preserve resolved cwd and valid timeout seconds without imposing a narrower millisecond bound.
          cwd: "",
          timeoutSeconds: Number.MAX_SAFE_INTEGER,
        } }],
        {
          sessionId: "sess-route-shadow",
          permissionContext: { trustOrigin: "llm-tool-arg" },
          callbacks: { onToolEnd },
        },
      );

      expect(result).toMatchObject({
        is_error: true,
        executionPlan: { mode: "plain" },
      });
      expect(result.content).toContain("Shell path policy: unresolved command operand");
      expect(onToolEnd).toHaveBeenCalledOnce();
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        toolUseId: "tu-route-shadow",
        executionRoute: expect.objectContaining({
          decision: "analysis-required",
          route: null,
          fallback: "analysis-uncertain",
          cwd: process.cwd(),
          runtimeLimits: {
            timeoutSeconds: Number.MAX_SAFE_INTEGER,
            background: false,
          },
          unresolvedRequirements: [{
            classification: "analysis-uncertain",
            source: "shell-path-policy",
            kind: "dynamic-path",
          }],
        }),
      }));
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("executes repeated conditions with literal operands and equivalent branches on the host", async () => {
    setShellSandboxRequestedAtBoot(false);
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-conditions-"));
    try {
      const { executor, executionEntries, events } = makeExecutor(dir, "allow", new BashAstValidator({ mode: "deny" }));
      const conditions = Array.from({ length: 8 }, (_, index) => `if test -d branch${index}; then :; fi`).join("; ");
      const [result] = await executor.executeAll(
        [{ id: "condition-check", name: "bash", input: { command: `${conditions}; printf ok > marker` } }],
        { sessionId: "condition-check", executionCwd: dir, permissionContext: { trustOrigin: "llm-tool-arg" } },
      );
      expect(result?.is_error, result?.content).toBeFalsy();
      expect(existsSync(join(dir, "marker"))).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        executionRoute: expect.objectContaining({ decision: "selected", route: "host", unresolvedRequirements: [] }),
      }));
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it.each([
    { route: "host", change: "none" },
    { route: "contained", change: "none" },
    { route: "host", change: "mode" },
    { route: "contained", change: "mode" },
    { route: "contained", change: "session rule" },
  ])("checks the $route analysis-limit answer after a policy change of $change", async ({ route, change }) => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    if (route === "contained") activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-analysis-limit-"));
    const abort = new AbortController();
    try {
      const cards: ApprovalRequest[] = [];
      const owner = { isDestroyed: () => false, send: (channel: string, card: ApprovalRequest) => {
        if (channel === "ave:approval:request") cards.push(card);
      } };
      const gate = new ApprovalGate(testSurface(owner));
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      const permissions = new PermissionManager(join(dir, "permissions.json"));
      permissions.setMode("allow");
      const validator = new BashAstValidator({ mode: "deny" });
      const executor = new ToolExecutor(registry, undefined, permissions, validator, gate);
      const tests = Array.from({ length: 7 }, (_, index) => `if test -f q${index}; then v${index}=1; fi`).join("; ");
      const pending = executor.executeAll(
        [{ id: "tu-analysis-limit", name: "bash", input: { command: `${tests}; printf ok > marker` } }],
        { sessionId: "sess-analysis-limit", executionCwd: dir, permissionContext: { trustOrigin: "llm-tool-arg" }, abortSignal: abort.signal },
      );
      const opened = await Promise.race([
        vi.waitFor(() => {
          expect(cards).toHaveLength(1);
          return true;
        }, { timeout: 30_000 }),
        pending.then(([result]) => result?.content),
      ]);
      expect(opened).toBe(true);
      expect(cards[0]).toMatchObject({ reason: SHELL_ANALYSIS_LIMIT_REASON, reasonCode: "shell-analysis-limit", allowedChoices: ["allow-once", "deny-once"] });
      expect(existsSync(join(dir, "marker"))).toBe(false);
      const [card] = cards;
      if (!card) throw new Error("no approval card");
      const recheck = vi.spyOn(permissions, "checkDetailed");
      if (change === "mode") permissions.setMode("strict");
      if (change === "session rule") permissions.addSessionRule("sess-analysis-limit", "Bash(printf ready)");
      gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(owner));
      const [result] = await pending;
      if (change === "mode") {
        expect(result?.is_error).toBe(true);
        expect(result?.content).toContain("Permission policy changed while approval was pending");
      } else {
        expect(result?.is_error, result?.content).toBeFalsy();
      }
      if (change === "session rule") {
        expect(recheck.mock.results[0]?.value).toMatchObject({ decision: "ask", forceModal: true, reasonCode: "shell-analysis-limit" });
      }
      expect(existsSync(join(dir, "marker"))).toBe(change !== "mode");
      expect(operatorHarness.consumeCount).toBe(route === "contained" && change !== "mode" ? 1 : 0);
    } finally {
      abort.abort();
      await cleanupTmpDir(dir);
    }
  }, 60_000);

  it.each([false, true])("keeps a competing floor or saved deny for a bounded command (denied: %s)", async (denied) => {
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-analysis-limit-principal-"));
    const abort = new AbortController();
    try {
      const cards: ApprovalRequest[] = [];
      const owner = { isDestroyed: () => false, send: (channel: string, card: ApprovalRequest) => {
        if (channel === "ave:approval:request") cards.push(card);
      } };
      const gate = new ApprovalGate(testSurface(owner));
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      const manager = new PermissionManager(join(dir, "permissions.json"));
      manager.setMode("allow");
      if (denied) await manager.addRulePersist({ action: "deny", pattern: "Bash(printf denied)" }, { kind: "user" });
      const check = vi.spyOn(manager, "checkDetailed");
      const executor = new ToolExecutor(registry, undefined, manager, new BashAstValidator({ mode: "deny" }), gate);
      const tail = Array.from({ length: Math.ceil(MAX_SHELL_ANALYSIS_TOKENS / 20) }, () => `:${" x".repeat(19)}`).join("; ");
      const command = denied ? `printf denied; bash -c '${tail}'` : `${tail}; :`;
      const pending = executor.executeAll(
        [{ id: "principal-limit", name: "bash", input: { command } }],
        { sessionId: "principal-limit", executionCwd: dir, permissionContext: { trustOrigin: "llm-tool-arg", otherPrincipal: true }, abortSignal: abort.signal },
      );
      if (denied) {
        const [result] = await pending;
        expect(result?.is_error).toBe(true);
        expect(check.mock.results[0]?.value).toMatchObject({ decision: "deny", reasonCode: "rule-deny" });
        expect(cards).toHaveLength(0);
        return;
      }
      const card = await Promise.race([
        vi.waitFor(() => {
          const [opened] = cards;
          if (opened === undefined) throw new Error("No approval card");
          return opened;
        }),
        pending.then(([result]) => { throw new Error(result?.content); }),
      ]);
      const decision = check.mock.results[0]?.value;
      expect(decision).toMatchObject({ decision: "ask", reasonCode: "other-principal", forceModal: true });
      expect(card).toMatchObject({ reason: decision?.reason, shellAnalysisLimited: true, args: { command }, allowedChoices: ["allow-once", "deny-once"] });
      gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(owner));
      await pending;
    } finally {
      abort.abort();
      await cleanupTmpDir(dir);
    }
  });

  it.each(["host", "contained"] as const)("denies a structural refusal on the %s route without a card", async (route) => {
    setShellSandboxRequestedAtBoot(false);
    if (route === "contained") activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-structural-refusal-"));
    try {
      const gate = new ApprovalGate(testSurface({ isDestroyed: () => false, send: vi.fn() }));
      const request = vi.spyOn(gate, "requestAndWait");
      const { executor, executionEntries, events } = makeExecutor(dir, "allow", new BashAstValidator({ mode: "deny" }), undefined, gate);
      const [result] = await executor.executeAll(
        [{ id: "structural-refusal", name: "bash", input: { command: 'printf "%s" "$IFS"' } }],
        { sessionId: "structural-refusal", executionCwd: dir, permissionContext: { trustOrigin: "llm-tool-arg" } },
      );
      expect(result?.is_error).toBe(true);
      expect(result?.content).toContain("ifs-command-injection");
      expect(request).not.toHaveBeenCalled();
      expect(operatorHarness.consumeCount).toBe(0);
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        executionRoute: expect.objectContaining({ route: route === "host" ? "host" : "disposable-container" }),
      }));
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("executes recursive work in the verified disposable guest and records the consumed route", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-disposable-"));
    try {
      const { executor, executionEntries, events } = makeExecutor(dir, "allow");
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-disposable",
          name: "bash",
          input: {
            command: "mkdir source && printf ok > source/input && cp -r source copied",
            timeoutSeconds: 30,
          },
        }],
        {
          sessionId: "sess-route-disposable",
          executionCwd: dir,
          permissionContext: {
            trustOrigin: "llm-tool-arg",
            approvalSurface: "unavailable",
          },
        },
      );

      expect(result?.is_error).toBeUndefined();
      expect(result?.content).not.toContain("recursive-traversal");
      expect(operatorHarness.acquireCount).toBeGreaterThanOrEqual(2);
      expect(operatorHarness.consumeCount).toBe(1);
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        executionRoute: expect.objectContaining({
          decision: "selected",
          route: "disposable-container",
          unresolvedRequirements: [{
            classification: "analysis-uncertain",
            source: "shell-path-policy",
            kind: "recursive-traversal",
          }],
        }),
      }));
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("executes an unresolved path only after the disposable route consumes live authority", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-dynamic-"));
    try {
      const { executor, executionEntries, events } = makeExecutor(dir, "allow");
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-dynamic",
          name: "bash",
          input: { command: "test ! -e \"$(printf missing-file)\"", timeoutSeconds: 30 },
        }],
        {
          sessionId: "sess-route-dynamic",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg" },
        },
      );

      expect(result?.is_error).toBeUndefined();
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        executionRoute: expect.objectContaining({
          route: "disposable-container",
          unresolvedRequirements: [expect.objectContaining({ kind: "dynamic-path" })],
        }),
      }));
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("uses guest confinement instead of requesting an unavailable host directory grant", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const workspace = mkdtempSync(join(tmpdir(), "ave-execution-route-workspace-"));
    const outside = mkdtempSync(join(tmpdir(), "ave-execution-route-outside-"));
    const marker = join(outside, "written-in-guest");
    try {
      const { executor, executionEntries, events } = makeExecutor(workspace, "allow");
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-boundary",
          name: "bash",
          input: { command: `printf boundary-ok > ${JSON.stringify(marker)}` },
        }],
        {
          sessionId: "sess-route-boundary",
          executionCwd: workspace,
          permissionContext: {
            trustOrigin: "llm-tool-arg",
            approvalSurface: "unavailable",
          },
        },
      );

      expect(result?.is_error).toBeUndefined();
      expect(existsSync(marker)).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        executionRoute: expect.objectContaining({
          decision: "selected",
          route: "disposable-container",
        }),
      }));
    } finally {
      await cleanupTmpDir(workspace);
      await cleanupTmpDir(outside);
    }
  });

  it("grades an operator-container guest against the host shell plan: same-process is not a disposable substrate", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const workspace = mkdtempSync(join(tmpdir(), "ave-execution-route-operator-review-"));
    try {
      const { executor } = makeExecutor(workspace, "auto");
      const permissions = (executor as unknown as { permissionManager: PermissionManager }).permissionManager;
      permissions.hasReviewer = () => true;
      const dispatched: Array<Record<string, unknown>> = [];
      permissions.dispatchReviewer = vi.fn(async (_toolName, input) => {
        dispatched.push(input as Record<string, unknown>);
        return {
          verdict: { level: "medium", reason: "shell unclassified" },
          judge: reviewerJudgeOutcomeForTest("deny", "shell unclassified"),
          outcome: "fresh",
          cacheReason: "miss-not-found",
        };
      }) as typeof permissions.dispatchReviewer;

      const [result] = await executor.executeAll(
        [{ id: "tu-route-operator-review", name: "bash", input: { command: "printenv | head -3" } }],
        {
          sessionId: "sess-route-operator-review",
          executionCwd: workspace,
          permissionContext: {
            trustOrigin: "llm-tool-arg",
            approvalSurface: "unavailable",
            headless: true,
          },
        },
      );

      expect(dispatched).toHaveLength(1);
      expect(dispatched[0].disposableSubstrate).toBeUndefined();
      expect(dispatched[0].hostShellExecutionPlan).toBeDefined();
      expect(result?.is_error).toBe(true);
    } finally {
      await cleanupTmpDir(workspace);
    }
  });

  it("strips a caller-supplied substrate on a host-routed call: headless host still requires a saved rule", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    const workspace = mkdtempSync(join(tmpdir(), "ave-execution-route-host-inherited-"));
    try {
      const { executor } = makeExecutor(workspace, "allow");
      const permissions = (executor as unknown as { permissionManager: PermissionManager }).permissionManager;
      permissions.setMode("auto");
      permissions.hasReviewer = () => true;
      const dispatched: Array<Record<string, unknown>> = [];
      permissions.dispatchReviewer = vi.fn(async (_toolName, input) => {
        dispatched.push(input as Record<string, unknown>);
        return {
          verdict: { level: "medium", reason: "shell unclassified" },
          judge: reviewerJudgeOutcomeForTest("deny", "shell unclassified"),
          outcome: "fresh",
          cacheReason: "miss-not-found",
        };
      }) as typeof permissions.dispatchReviewer;

      const [result] = await executor.executeAll(
        [{ id: "tu-route-host-inherited", name: "bash", input: { command: "uname -m" } }],
        {
          sessionId: "sess-route-host-inherited",
          executionCwd: workspace,
          permissionContext: {
            trustOrigin: "llm-tool-arg",
            approvalSurface: "unavailable",
            headless: true,
            // A value smuggled in on the caller's context must not survive.
            disposableShellRoute: true,
            disposableSubstrate: { authority: "workload-broker", id: "9".repeat(64) },
          },
        },
      );

      expect(dispatched).toHaveLength(0);
      expect(result).toMatchObject({ is_error: true, content: HEADLESS_HOST_RULE_REQUIRED_MESSAGE });
    } finally {
      await cleanupTmpDir(workspace);
    }
  });

  it("keeps an explicit-host request inside the disposable guest without requiring a desktop", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-explicit-"));
    try {
      const { executor } = makeExecutor(dir, "allow");
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-explicit",
          name: "bash",
          input: {
            command: "printf explicit-ok",
            executionMode: "host",
            justification: "exercise the strongest reachable execution substrate",
          },
        }],
        {
          sessionId: "sess-route-explicit",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg", headless: true },
        },
      );

      expect(result).toMatchObject({ content: "explicit-ok" });
      expect(result?.is_error).toBeUndefined();
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("fails closed when the disposable process changes before final route issuance", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    operatorHarness.failAfter = 1;
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-changed-"));
    const marker = join(dir, "must-not-exist");
    try {
      const { executor } = makeExecutor(dir, "allow");
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-changed",
          name: "bash",
          input: { command: `printf no > ${JSON.stringify(marker)}` },
        }],
        {
          sessionId: "sess-route-changed",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg" },
        },
      );

      expect(result).toMatchObject({ is_error: true });
      expect(result?.content).toContain("capability-process-changed");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("revalidates after a delayed PreToolUse hook and blocks a changed process before spawn", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-post-hook-change-"));
    const marker = join(dir, "copied", "input");
    const scriptHookManager = {
      runPreToolUse: vi.fn(async () => {
        await Promise.resolve();
        operatorHarness.failAfter = operatorHarness.acquireCount;
        return { decision: "allow" as const, reason: "test hook completed", results: [] };
      }),
      runPostToolUse: vi.fn(async () => ({
        decision: "allow" as const,
        reason: "noop",
        results: [],
      })),
      runPermissionRequest: vi.fn(async () => ({
        decision: "allow" as const,
        reason: "noop",
        results: [],
      })),
    };
    try {
      const { executor } = makeExecutor(dir, "allow", undefined, scriptHookManager);
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-post-hook-change",
          name: "bash",
          input: {
            command: "mkdir source && printf no > source/input && cp -r source copied",
          },
        }],
        {
          sessionId: "sess-route-post-hook-change",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg" },
        },
      );

      expect(scriptHookManager.runPreToolUse).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ is_error: true });
      expect(result?.content).toContain("capability-process-changed");
      expect(operatorHarness.consumeCount).toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("retains structural syntax rejection inside a disposable guest", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-structural-"));
    try {
      const { executor } = makeExecutor(dir, "allow", new BashAstValidator({ mode: "deny" }));
      const [result] = await executor.executeAll(
        [{
          id: "tu-route-structural",
          name: "bash",
          input: { command: "printf ok | $UNRESOLVED_PROGRAM" },
        }],
        {
          sessionId: "sess-route-structural",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg" },
        },
      );

      expect(result).toMatchObject({ is_error: true });
      expect(result?.content).toContain("bash-ast/");
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it.each([
    ["Ave secret directory", "cat ~/.ave/secrets/provider.key", "**/.ave/secrets/**"],
    ["legacy secret file", "cat ./ave-secrets.json", "**/ave-secrets.json"],
  ])("keeps %s behind the sensitive-path hard block in a disposable guest", async (_label, command, pattern) => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-sensitive-"));
    const execute = vi.spyOn(BashTool.prototype, "execute").mockResolvedValue({ output: "unexpected shell execution", isError: false });
    try {
      const { executor, executionEntries, events } = makeExecutor(dir, "allow");
      const [result] = await executor.executeAll(
        [{ id: "tu-route-sensitive", name: "bash", input: { command } }],
        {
          sessionId: "sess-route-sensitive",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "unavailable" },
        },
      );

      expect(result).toMatchObject({ is_error: true });
      expect(result?.content).toContain(pattern);
      expect(events).toContainEqual(expect.objectContaining({ event: "permission_decision", tool: "bash" }));
      expect(executionEntries()).toContainEqual(expect.objectContaining({
        decision: "deny", executionRoute: expect.objectContaining({ route: "disposable-container" }),
      }));
      expect(operatorHarness.consumeCount).toBe(0);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
      await cleanupTmpDir(dir);
    }
  });

  it.each(["strict", "auto", "allow"] as const)("keeps protected mutations headless-denied in a qualified guest in %s mode", async (mode) => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    activateDisposableCapability();
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-protected-"));
    try {
      const { executor } = makeExecutor(dir, mode);
      const [result] = await executor.executeAll(
        [{ id: `tu-route-protected-${mode}`, name: "bash", input: {
          command: "mkdir -p .git && printf blocked > .git/config",
        } }],
        { sessionId: `sess-route-protected-${mode}`, executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg", headless: true, approvalSurface: "unavailable" } },
      );
      expect(result).toMatchObject({ is_error: true });
      expect(result?.content).toContain("Nobody can approve this request; do not retry.");
      expect(operatorHarness.consumeCount).toBe(0);
      expect(existsSync(join(dir, ".git", "config"))).toBe(false);
    } finally { await cleanupTmpDir(dir); }
  });

  it("does not reach a control-plane-like path when the process is not a qualified v1 guest", async () => {
    __resetActiveSandboxCapabilityForTest();
    setShellSandboxRequestedAtBoot(false);
    const marker = "/logs/ave-control-route-test";
    expect(existsSync(marker)).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "ave-execution-route-unqualified-"));
    try {
      const { executor } = makeExecutor(dir, "allow");
      const [result] = await executor.executeAll(
        [{ id: "tu-route-unqualified", name: "bash", input: {
          command: `printf blocked > ${marker}`,
        } }],
        {
          sessionId: "sess-route-unqualified",
          executionCwd: dir,
          permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "unavailable" },
        },
      );

      expect(result).toMatchObject({ is_error: true });
      expect(existsSync(marker)).toBe(false);
    } finally {
      await cleanupTmpDir(dir);
    }
  });
});
