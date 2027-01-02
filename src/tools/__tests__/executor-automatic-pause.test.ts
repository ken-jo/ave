import { testSurface } from "../../__tests__/support/approval-surface.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { requiredFixture } from "../../__tests__/support/required-fixture.js";
import { planApprovalCardRule } from "../../permissions/approval-rule-save.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest,
  setActiveSandboxCapability, setContainerShellSubstrate, setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { trackInvocationCorrelations, collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { InMemoryHostInvocationStartCasStore } from "../pipeline/rationale-ticket-lifecycle.js";
import { registerRunSession, __resetRunGrantsForTest } from "../../permissions/run-grants.js";
import { randomUUID } from "node:crypto";
import * as decisionProjection from "../pipeline/audit-entries.js";
import { t } from "../../i18n/index.js";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../../shared/unanswered-card-close.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import * as approvalGate from "../../permissions/approval-gate.js";
import { ApprovalGate, answeredApprovalProvenance, answeredRecordForAction, type ApprovalDecision, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { JudgeContractError } from "../../permissions/judge/judge-contract.js";
import { DEFAULT_JUDGE_SETTINGS } from "../../permissions/judge/judge-settings.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { LlmRiskClassifier, type LlmReviewerProvider, type RiskVerdict } from "../../permissions/reviewer/risk-classifier.js";
import { LlmRationaleScopeReviewer } from "../../permissions/reviewer/rationale-scope-reviewer.js";
import * as approvals from "../../permissions/user-approval-store.js";
import type { ApprovalMemory } from "../../shared/permissions-events.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { createDynamicTool, type ToolExecutionContext } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { BashTool } from "../shell-tools.js";
import * as invocationExecution from "../invocation-execution.js";
import * as hostShellPermits from "../../permissions/host-shell-execution-permit.js";
import * as preparedShell from "../prepared-shell-invocation.js";
import * as userOwnedSurface from "../pipeline/user-owned-surface.js";
import { HostExitAbortError } from "../../shared/host-exit-abort.js";
import { WriteFileTool } from "../file-tools.js";
import { approvalIdentityFor } from "../pipeline/display-mask.js";
import { createTestRequestAnchor, rationaleResponseFor } from "../pipeline/__tests__/rationale-fixtures.js";
import { InMemoryHostAnchorRoundCasStore } from "../pipeline/rationale-control.js";
import { RationaleHostCoordinator } from "../pipeline/rationale-host-coordinator.js";
import { InProcessRationaleTicketStore } from "../pipeline/rationale-ticket-store.js";
import { tryUserApprovalMemorySkip } from "../pipeline/approval-memory-skip.js";
import { ToolRegistry } from "../registry.js";
import { makeWriteProbeTool } from "./approval-memory-test-fixtures.js";
import { userPermissionContext } from "./tool-context-fixture.js";

const invocationCorrelationId = trackInvocationCorrelations();

withSourceHostResources();

const SESSION_ID = "automatic-pause-session";
const resources = new PermissionTestResources();
let logs: ReturnType<typeof collectPermissionEvents>;
let terminalProjection: ReturnType<typeof instrumentTerminalDecisions>;
function instrumentTerminalDecisions() {
  return vi.spyOn(decisionProjection, "permissionAuditEntryFromToolCall");
}
beforeEach(() => {
  logs = collectPermissionEvents();
  terminalProjection = instrumentTerminalDecisions();
});

function projectedDecisions() {
  return terminalProjection.mock.results.flatMap((result) => {
    if (result.type !== "return") return [];
    const entry = result.value;
    const event = decisions(entry.toolUseId).findLast((candidate) => candidate.decision === entry.decision);
    return [{ ...entry, terminalKind: event?.terminalKind }];
  });
}

function decisions(toolUseId?: string) {
  return logs.events.filter((entry) => entry.event === "permission_decision" && (toolUseId === undefined || entry.correlationId === invocationCorrelationId(toolUseId)));
}

afterEach(async () => {
  vi.restoreAllMocks();
  approvals.__resetSessionStoreForTest();
  logs.restore();
  await resources.cleanup();
  vi.useRealTimers();
});

async function subject(sessionId = SESSION_ID) {
  const root = resources.makeTmpDir("ave-executor-pause-");

  let level: RiskVerdict["level"] = "low";
  const complete = vi.fn<LlmReviewerProvider["complete"]>(async () => ({
    text: JSON.stringify({ level, reason: "reviewed action" }),
    tokensIn: 1, tokensOut: 1, costUsd: 0,
  }));
  const manager = new PermissionManager(join(root, "permissions.json"));
  const cache = resources.makeVerdictCache(join(root, "verdicts.jsonl"));
  manager.setMode("auto");

  manager.setReviewer({
    classifier: new LlmRiskClassifier({ complete }, "review-model", "deny", {}, {
      maxAttempts: 1, baseDelayMs: 0, jitterPct: 0,
    }),
    cache,
    recentlyDenied: makeRecentlyDeniedStore(join(root, "recently-denied.json")),
  });
  manager.setJudge({
    settings: {
      ...DEFAULT_JUDGE_SETTINGS, chain: [],
      categories: { ...DEFAULT_JUDGE_SETTINGS.categories },
      breaker: { ...DEFAULT_JUDGE_SETTINGS.breaker },
    },
    chain: [], breaker: manager.getJudgeBreaker(),
  });
  const review = (input: Record<string, unknown>) => manager.dispatchReviewer("write_probe", {
    invocationId: randomUUID(),
    sessionId, source: "builtin", category: "write", pathFields: ["path"],
    finalInput: input, executionCwd: root, allowedDirectories: [root],
    sensitivePathsAdjacent: [], trustOrigin: "user-keyboard",
  });
  const pause = async () => {
    level = "high";
    for (let index = 0; index < 3; index += 1) {
      await review({ path: join(root, `blocked-${index}.txt`) });
    }
    level = "low";
    expect(manager.isAutomatedApprovalPaused(sessionId)).toBe(true);
  };
  return { root, manager, complete, pause, review, sessionId, setLevel: (value: RiskVerdict["level"]) => { level = value; } };
}

async function rationaleContinuation(surface: "native" | "unavailable" = "native") {
  const current = await subject("ef975fd1-380d-4acf-8e50-7f1535885ebc");
  current.setLevel("high");

  const execute = vi.fn(async () => "sealed write completed");
  const registry = new ToolRegistry();
  registry.register(makeWriteProbeTool(execute));
  const hooks = new ScriptHookManager();
  const { gate, cards, approve } = manualGate();
  const scopeComplete = vi.fn<LlmReviewerProvider["complete"]>(async () => ({
    text: JSON.stringify({ level: "medium", reason: "bounded action", scopeAlignment: "aligned", scopeReasons: ["sealed target matches the request"] }),
    tokensIn: 1, tokensOut: 1, costUsd: 0,
  }));
  const ticketStore = new InProcessRationaleTicketStore();
  const coordinator = new RationaleHostCoordinator({
    requestAnchor: createTestRequestAnchor({ sessionId: current.sessionId }),
    userRoleTexts: ["Perform the requested operation."],
    rationaleProvenance: { startedFromUserKeyboard: true, taint: "none" },
    ticketStore,
    rationaleScopeReviewer: new LlmRationaleScopeReviewer({ complete: scopeComplete }, "review-model"),
    approvalGate: gate,
    getRationalePolicyEpoch: () => "policy-one",
    getRegistryGeneration: () => "registry-one",
    getSandboxGeneration: () => "sandbox-one",
    anchorRoundCas: new InMemoryHostAnchorRoundCasStore(),
    hostInvocationStartCas: new InMemoryHostInvocationStartCasStore(),
  });
  const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
  const options = {
    sessionId: current.sessionId, executionCwd: current.root,
    permissionContext: userPermissionContext({
      trustOrigin: "llm-tool-arg", additionalDirectories: [current.root],
    }),
  };
  const initial = await executor.executeConversationBatch([
    { id: "sealed-coordinator-write", name: "write_probe", input: { path: join(current.root, "sealed.txt") } },
  ], { ...options, rationaleRuntime: coordinator });
  expect(initial.outcome).toBe("rationale-required");
  if (initial.outcome !== "rationale-required") throw new Error("Expected rationale control");
  const control = initial.control.control;
  const round = await coordinator.handleRationaleRoundResult({
    ticketId: control.ticketId,
    result: { kind: "calls", calls: [{ id: "explain-sealed-write", name: "permission_rationale", input: rationaleResponseFor(control, "Write the requested sealed target.") }] },
  });
  expect(round).toMatchObject({ autoApproved: true, reevaluation: { outcome: "fresh", scopeAlignment: "aligned" } });
  expect(scopeComplete).toHaveBeenCalledOnce();
  expect(cards).toHaveLength(0);
  const sealed = await coordinator.createSealedResume({ ticketId: control.ticketId, currentEligibilityContext: control.eligibilityContext });
  if (!sealed) throw new Error("Expected authentic coordinator resume");
  expect(ticketStore.isAuthenticConsumedAllowOnceReceipt(sealed.hostConsumedAllowOnceReceipt, Date.now())).toBe(true);
  const { reached, release } = heldPreToolUse(hooks);
  const resumeOptions = { ...options, rationaleResumeRuntime: coordinator, permissionContext: { ...options.permissionContext,
    ...(surface === "unavailable" ? { approvalSurface: "unavailable" as const } : {}),
  } };
  return { ...current, execute, hooks, reached, release, gate, cards, approve, executor, sealed, resumeOptions };
}

function manualGate() {
  const cards: ApprovalRequest[] = [];
  const parkedAt = new Map<string, number>();
  const cardWaiters: Array<{ count: number; resolve: () => void }> = [];
  const nativeWebContents = {
    isDestroyed: () => false,
    send(channel: string, request: ApprovalRequest) {
      if (channel === "ave:approval:request") {
        parkedAt.set(request.id, Date.now());
        cards.push(request);
        for (const waiter of cardWaiters.splice(0)) {
          if (cards.length >= waiter.count) waiter.resolve();
          else cardWaiters.push(waiter);
        }
      }
    },
  };
  // Waits for the card itself rather than polling against a deadline, which a slow reviewer on a loaded host
  // outlasts. An invocation that settles without showing the card fails at once instead of hanging.
  const cardsReached = async (count: number, pending: Promise<unknown>): Promise<void> => {
    const reached = cards.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => { cardWaiters.push({ count, resolve }); });
    await Promise.race([reached, pending.then((results) => {
      throw new Error(`invocation settled before card ${count} was shown: ${JSON.stringify(results)}`);
    })]);
    expect(cards).toHaveLength(count);
  };
  const gate = new ApprovalGate(testSurface(nativeWebContents));
  const answer = (card: ApprovalRequest, choice: "allow-once" | "allow-always" | "deny-once") => gate.resolveFromDesktopRenderer(card.id, {
    requestId: card.id, choice, nonce: card.nonce, hmac: card.hmac,
  }, testSurface(nativeWebContents));
  const approve = (card: ApprovalRequest) => answer(card, "allow-once");
  const deny = (card: ApprovalRequest) => answer(card, "deny-once");
  return { gate, cards, cardsReached, answer, approve, deny, parkedAt, nativeWebContents };
}

function heldHandlerFinalizers(toolUseId: string, count: number) {
  const waits = Array.from({ length: count }, () => {
    let enter!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    return { enter, release, reached, held };
  });
  const execute = invocationExecution.executeAuthorizedToolInvocation;
  let attempts = 0;
  let observed: invocationExecution.ExecutionStageContext | undefined;
  vi.spyOn(invocationExecution, "executeAuthorizedToolInvocation").mockImplementation(context => {
    if (context.toolUse.id !== toolUseId) return execute(context);
    observed = context;
    return execute({ ...context, finalizeExecutionRouteGrant: async () => {
      const wait = waits[attempts++];
      if (wait) { wait.enter(); await wait.held; }
      return context.finalizeExecutionRouteGrant?.();
    } });
  });
  return { waits, observed: () => observed };
}

function heldPreToolUse(hooks = new ScriptHookManager()) {
  const runPreToolUse = hooks.runPreToolUse.bind(hooks);
  let enter!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { enter = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(hooks, "runPreToolUse").mockImplementationOnce(async (...args) => {
    enter();
    await held;
    return runPreToolUse(...args);
  });
  return { hooks, reached, release };
}

function denyingGate() {
  const cards: ApprovalRequest[] = [];
  const nativeWebContents = {
    isDestroyed: () => false,
    send(channel: string, request: ApprovalRequest) {
      if (channel !== "ave:approval:request") return;
      cards.push(request);
      queueMicrotask(() => gate.resolveFromDesktopRenderer(request.id, {
        requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac,
      }, testSurface(nativeWebContents)));
    },
  };
  const gate = new ApprovalGate(testSurface(nativeWebContents));
  return { gate, cards };
}

async function remember(root: string, input: Record<string, unknown>, memory?: ApprovalMemory) {
  await approvals.recordApproval("write_probe", approvals.canonicalStringify(input), "builtin", {
    scope: "session", sessionId: SESSION_ID, verdictAtApproval: memory ? "high" : "low", nlJustification: null,
    trustOrigin: "user-keyboard",
    workingDirectoryIdentity: approvals.captureApprovalWorkingDirectory(root).identity,
    ...(memory ? { approvalCacheKey: approvals.approvalCacheKeyIdentity("write-scope", memory) } : {}),
  });
}

function memoryReview(current: Awaited<ReturnType<typeof subject>>, input: Record<string, unknown>, memory: ApprovalMemory, manager = current.manager) {
  return tryUserApprovalMemorySkip(
    "write_probe", "builtin", "write", ["path"], input, current.root, [current.root], [],
    userPermissionContext({ approvalMemory: memory }), "write-scope", {},
    randomUUID(),
    undefined, undefined, undefined, undefined, undefined, SESSION_ID, undefined,
    manager.dispatchReviewer.bind(manager),
  );
}


describe("executor automated approval pause", () => {
  // These rows were written for cards that close after five minutes; that is now one choice of the person's setting.
  beforeEach(() => applyUnansweredCardCloseMinutes(5));
  afterEach(() => applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES));
  it("denies a late hook replacement without replaying an earlier completed hook effect", async () => {
    const current = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const hooks = new ScriptHookManager();
    let completedEffects = 0;
    const runPre = hooks.runPreToolUse.bind(hooks);
    vi.spyOn(hooks, "runPreToolUse").mockImplementationOnce(async (...args) => {
      completedEffects += 1;
      return runPre(...args);
    });
    vi.spyOn(hooks, "runPermissionRequest").mockResolvedValueOnce({
      decision: "allow", reason: "replace late input", results: [],
      updatedInput: { path: join(current.root, "replacement.txt") },
    });
    const { gate, cards } = manualGate();
    const held = heldHandlerFinalizers("late-hook-replacement", 1);
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "late-hook-replacement", name: "write_probe", input: { path: join(current.root, "original.txt") } }], {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
    });
    await held.waits[0].reached;
    await current.pause();
    held.waits[0].release();
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("Hook input mutation is not allowed after handler entry");
    expect(completedEffects).toBe(1);
    expect(hooks.runPreToolUse).toHaveBeenCalledOnce();
    expect(cards).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["caller", "quit", "project-scope-changed", "scope-before-stop", "stop-before-scope", "timeout-before-stop", "refusal-before-quit"] as const)("cancels a pending late native card without entering the handler (%s)", async (by) => {
    const f = await subject();
    const controller = new AbortController();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve, nativeWebContents } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "cancel-late-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root, abortSignal: controller.signal,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    if (by === "timeout-before-stop") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    release();
    await cardsReached(1, pending);
    expect(gate.pendingCount).toBe(1);
    if (by === "timeout-before-stop") vi.advanceTimersByTime(TOOL_TIMEOUT_POLICY.approvalGateUserWaitMs);
    if (by === "refusal-before-quit") {
      const [card] = cards;
      expect(gate.resolveFromDesktopRenderer(card.id, {
        requestId: card.id, choice: "allow-once", nonce: "invalid", hmac: card.hmac,
      }, testSurface(nativeWebContents))?.choice).toBe("deny-once");
    }
    const cancelScope = () => gate.cancelPendingRequest(cards[0].id, SESSION_ID, "project-scope-changed");
    const scopeSettles = by === "project-scope-changed" || by === "scope-before-stop";
    if (scopeSettles) {
      expect(cancelScope()).toBe(true);
      expect(controller.signal.aborted).toBe(false);
    }
    if (by !== "project-scope-changed") {
      controller.abort(by === "quit" || by === "refusal-before-quit" ? new HostExitAbortError() : new Error("caller cancelled pending late card"));
    }
    if (by === "stop-before-scope") expect(cancelScope()).toBe(false);
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(gate.pendingCount).toBe(0);
    expect(approve(cards[0])).toBeNull();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
    const rows = projectedDecisions();
    if (by === "quit") {
      expect(rows.at(-1)).toMatchObject({ decision: "deny", toolUseId: "cancel-late-card", denyReasons: [{ reason: "host-shutdown" }], trustOrigin: "unknown" });
    } else if (by === "timeout-before-stop" || by === "refusal-before-quit") {
      const reason = by === "timeout-before-stop" ? "approval request expired" : "approval rejected by host";
      expect.soft(result.content).toBe(by === "timeout-before-stop" ? t("be_executor.approvalExpired", { name: "write_probe" })
        : t("be_executor.approvalRejectedByHost", { name: "write_probe", reason: "approval integrity check failed" }));
      expect(rows.at(-1)).toMatchObject({ decision: "deny", terminalKind: "denied", trustOrigin: "unknown", denyReasons: [{ reason, source: "approval-gate" }] });
    } else if (scopeSettles) {
      const detail = "project-scope-changed";
      expect.soft(result.content).toContain(detail);
      expect.soft(rows.at(-1)).toMatchObject({ decision: "deny", terminalKind: "cancelled", toolUseId: "cancel-late-card",
        denyReasons: [expect.objectContaining({ reason: expect.stringContaining(detail) })], trustOrigin: "unknown" });
      expect(decisions("cancel-late-card")).toContainEqual(expect.objectContaining({ decision: "deny", terminalKind: "cancelled" }));
    } else {
      expect(result.content).toBe(t("be_executor.toolExecutionCancelled"));
      expect(rows.at(-1)).toMatchObject({ decision: "deny", terminalKind: "cancelled", toolUseId: "cancel-late-card" });
    }
  });

  it("keeps an answered late denial as the user's when the quit lands before the executor resumes", async () => {
    const f = await subject();
    const quit = new AbortController();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, deny } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "deny-late-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root, abortSignal: quit.signal,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    release();
    await cardsReached(1, pending);
    // The person's answer settles the gate; the quit lands before the awaiting executor runs again.
    expect(deny(cards[0])?.choice).toBe("deny-once");
    quit.abort(new HostExitAbortError());
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    const rows = projectedDecisions();
    const denied = rows.filter((row) => row.toolUseId === "deny-late-card" && row.decision === "deny");
    expect(denied).toEqual([expect.objectContaining({ trustOrigin: "user-keyboard" })]);
    expect(JSON.stringify(denied)).not.toContain("host-shutdown");
  });

  it("asks for no shell reason on the late card of a file tool", async () => {
    const f = await subject();
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(vi.fn(async () => "wrote")));
    const held = heldHandlerFinalizers("late-file-card", 1);
    const { gate, cards, cardsReached, deny } = manualGate();
    const fields = vi.spyOn(approvalGate, "approvalReasonFields");
    const pending = new ToolExecutor(registry, undefined, f.manager, undefined, gate).executeAll(
      [{ id: "late-file-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }],
      { sessionId: SESSION_ID, executionCwd: f.root, permissionContext: userPermissionContext({ additionalDirectories: [f.root] }) });
    await held.waits[0].reached;
    await f.pause();
    held.waits[0].release();
    await cardsReached(1, pending);
    expect(fields).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ shell: false }));
    deny(cards[0]);
    await pending;
  });

  it("records a plugin-emitted write approved on a late desk card as the desk's", async () => {
    const f = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "plugin-late-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ trustOrigin: "plugin-emitted", additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    release();
    await cardsReached(1, pending);
    expect(approve(cards[0])?.choice).toBe("allow-once");
    const [result] = await pending;
    expect(result.is_error, result.content).not.toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    const rows = projectedDecisions();
    const allowed = rows.filter((row) => row.toolUseId === "plugin-late-card" && row.decision === "allow");
    expect(allowed.at(-1)).toMatchObject({ trustOrigin: "user-keyboard" });
  });

  it("binds a late card's answer to its invocation, so another invocation of the tool cannot settle with it", async () => {
    const f = await subject();
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(vi.fn(async () => "wrote")));
    const held = heldHandlerFinalizers("bound-late-card", 1);
    const { gate, cards, cardsReached, approve } = manualGate();
    const answered: ApprovalDecision[] = [];
    const requestAndWait = gate.requestAndWait.bind(gate);
    vi.spyOn(gate, "requestAndWait").mockImplementation(async (request) => {
      const decision = await requestAndWait(request);
      answered.push(decision);
      return decision;
    });
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "bound-late-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await held.waits[0].reached;
    await f.pause();
    held.waits[0].release();
    await cardsReached(1, pending);
    approve(cards[0]);
    const [result] = await pending;
    expect(result.is_error, result.content).not.toBe(true);
    expect(answered).toHaveLength(1);
    const provenance = answeredApprovalProvenance(answered[0]);
    expect(answeredRecordForAction(provenance, "allow", "write_probe", "bound-late-card").toolUseId).toBe("bound-late-card");
    expect(() => answeredRecordForAction(provenance, "allow", "write_probe", "other-invocation")).toThrow("does not settle this allow of write_probe");
  });

  it("settles caller cancellation while a late PermissionRequest hook is still held", async () => {
    const f = await subject();
    const controller = new AbortController();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const runPermissionRequest = hooks.runPermissionRequest.bind(hooks);
    let enterPermission!: () => void;
    let releasePermission!: () => void;
    const permissionReached = new Promise<void>((resolve) => { enterPermission = resolve; });
    const permissionHeld = new Promise<void>((resolve) => { releasePermission = resolve; });
    // If the cancelled invocation never settles, the await below hangs past its finally; the hook is still released
    // when the test ends, so the held invocation cannot outlive it.
    onTestFinished(() => releasePermission());
    vi.spyOn(hooks, "runPermissionRequest").mockImplementationOnce(async (...args) => {
      enterPermission();
      await permissionHeld;
      return runPermissionRequest(...args);
    });
    const { gate, cards } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "cancel-held-permission-hook", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root, abortSignal: controller.signal,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    release();
    await permissionReached;
    try {
      controller.abort(new Error("caller cancelled held permission hook"));
      expect((await pending)[0].is_error).toBe(true);
      expect(cards).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      releasePermission();
      await pending;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cards).toHaveLength(0);
    expect(gate.pendingCount).toBe(0);
    expect(execute).not.toHaveBeenCalled();
    const rows = projectedDecisions();
    expect(rows.some((row) => row.decision === "ask" && row.toolUseId === "cancel-held-permission-hook")).toBe(false);
  });

  it.each(["caller abort", "execution ceiling"] as const)("propagates %s into the actual handler after late native approval", async (interruption) => {
    const f = await subject();
    const controller = new AbortController();
    let enterHandler!: () => void;
    const handlerReached = new Promise<void>((resolve) => { enterHandler = resolve; });
    let handlerSignal: AbortSignal | undefined;
    const execute = vi.fn(async (_input: unknown, context: ToolExecutionContext) => {
      handlerSignal = context.abortSignal;
      if (!handlerSignal) throw new Error("Handler cancellation signal is missing");
      const signal = handlerSignal;
      enterHandler();
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "write_probe", description: "write probe", source: "builtin", category: "write", pathFields: ["path"],
      jsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, execute,
    }));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "interrupt-late-approved-handler", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root, abortSignal: controller.signal,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    release();
    await cardsReached(1, pending);
    if (interruption === "execution ceiling") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    approve(cards[0]);
    await handlerReached;
    expect(handlerSignal?.aborted).toBe(false);
    if (interruption === "caller abort") controller.abort(new Error("caller cancelled late-approved handler"));
    else await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.globalCeilingMs);
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(handlerSignal?.aborted).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(cards).toHaveLength(1);
    expect(gate.pendingCount).toBe(0);
    expect(controller.signal.aborted).toBe(interruption === "caller abort");
  });

  it.each(["native", "unavailable"] as const)("refuses a sealed resume when sibling reviews pause before fresh permission with %s approval", async (surface) => {
    const f = await rationaleContinuation(surface);
    const pending = f.executor.executeSealedRationaleResume(f.sealed.resumeRequest, f.resumeOptions);
    await f.reached;
    expect(f.execute).not.toHaveBeenCalled();
    await f.pause();
    f.release();
    const result = await pending;
    expect(result.is_error).toBe(true);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.cards).toHaveLength(0);
    expect(f.manager.isAutomatedApprovalPaused(f.sessionId)).toBe(true);
    const replay = await f.executor.executeSealedRationaleResume(f.sealed.resumeRequest, f.resumeOptions);
    expect(replay.is_error).toBe(true);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["policy", "remembered", "reviewer", "rationale", "fresh native", "late native"] as const)("honors pre-tool hooks and records terminal outcomes for %s approval", async (source) => {
    if (source === "rationale") {
      const f = await rationaleContinuation();
      const order: string[] = [];
      f.execute.mockImplementation(async () => { order.push("handler"); return "sealed write completed"; });
      const pending = f.executor.executeSealedRationaleResume(f.sealed.resumeRequest, f.resumeOptions);
      await f.reached;
      order.push("pre-hook-finished");
      f.release();
      expect((await pending).is_error).toBeUndefined();
      expect(order.indexOf("pre-hook-finished")).toBeLessThan(order.indexOf("handler"));
    expect(decisions().filter(({ decision }) => decision === "allow")).toHaveLength(1);
      return;
    }
    const f = await subject();
    const order: string[] = [];
    const execute = vi.fn(async () => { order.push("handler"); return "wrote"; });
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const input = { path: join(f.root, "common-gate.txt") };
    if (source === "policy") f.manager.setMode("allow");
    if (source === "remembered") await remember(f.root, input);
    if (source === "fresh native") f.setLevel("high");
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "common-gate-write", name: "write_probe", input }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    expect(f.complete).not.toHaveBeenCalled();
    if (source === "late native") await f.pause();
    order.push("pre-hook-finished");
    release();
    if (source === "late native" || source === "fresh native") {
      await cardsReached(1, pending);
      expect(execute).not.toHaveBeenCalled();
      order.push("late-card-approved");
      approve(cards[0]);
    }
    expect((await pending)[0].is_error).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(order.indexOf("pre-hook-finished")).toBeLessThan(order.indexOf("handler"));
    expect(decisions().filter(({ decision }) => decision === "allow")).toHaveLength(1);
    if (source === "late native") expect(order.indexOf("late-card-approved")).toBeLessThan(order.indexOf("handler"));
    expect(cards).toHaveLength(source === "fresh native" || source === "late native" ? 1 : 0);
  });

  it("honors an approved late native card when its log sink throws", async () => {
    const f = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "tampered-pending-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    release();
    await cardsReached(1, pending);
    vi.spyOn(console, "log").mockImplementation(() => { throw new Error("sink unavailable"); });
    const settled = pending.then((results) => ({ results, error: undefined }), (error: unknown) => ({ results: undefined, error }));
    approve(cards[0]);
    const outcome = await settled;
    expect(outcome.error).toBeUndefined();
    expect(outcome.results?.[0]?.is_error).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each(["approved", "expired"] as const)("keeps a late native card outside the execution ceiling until %s at the ordinary deadline", async (settlement) => {
    const f = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve, parkedAt } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "long-wait-card", name: "write_probe", input: { path: join(f.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await reached;
    await f.pause();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const requestAndWait = gate.requestAndWait.bind(gate);
    vi.spyOn(gate, "requestAndWait").mockImplementation(request => {
      vi.setSystemTime(Date.now() + 10);
      return requestAndWait(request);
    });
    release();
    await cardsReached(1, pending);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.globalCeilingMs + 1);
    expect(settled).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    // The wait starts when the card parks, after request preparation.
    await vi.advanceTimersByTimeAsync(parkedAt.get(cards[0].id)! + TOOL_TIMEOUT_POLICY.approvalGateUserWaitMs - Date.now() - 1);
    expect(settled).toBe(false);
    if (settlement === "approved") approve(cards[0]);
    else await vi.advanceTimersByTimeAsync(1);
    const [result] = await pending;
    if (settlement === "approved") expect(result.content).toBe("wrote");
    expect(result.is_error).toBe(settlement === "approved" ? undefined : true);
    expect(execute).toHaveBeenCalledTimes(settlement === "approved" ? 1 : 0);
    expect(cards).toHaveLength(1);
  });

  it("requires native approval when sibling reviews pause before fresh permission evaluation", async () => {
    const current = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "held-automatic-write", name: "write_probe", input: { path: join(current.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
    });
    await reached;
    expect(current.complete).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await current.pause();
    release();
    await cardsReached(1, pending);
    expect(execute).not.toHaveBeenCalled();
    expect(cards[0]).toMatchObject({ sessionId: SESSION_ID, toolName: "write_probe", });
    expect(cards[0].reason).toBe("Automated approval is paused for this turn; human approval is required.");
    expect(decisions("held-automatic-write")).toContainEqual(expect.objectContaining({ decision: "ask", tool: "write_probe" }));
    approve(cards[0]);
    const [result] = await pending;
    expect(result.is_error).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(hooks.runPreToolUse).toHaveBeenCalledOnce();
    expect(current.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it("honors a PermissionRequest denial before showing a late pause card", async () => {
    const current = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const denyReason = "operator approval hook refused this action";
    const permissionHook = vi.spyOn(hooks, "runPermissionRequest").mockResolvedValueOnce({
      decision: "deny", reason: denyReason, results: [],
    });
    const postHook = vi.spyOn(hooks, "runPostToolUse");
    const lifecycle = vi.spyOn(hooks, "runLifecycleEvent");
    const { gate, cards } = manualGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "held-hook-refused-write", name: "write_probe", input: { path: join(current.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
    });
    await reached;
    await current.pause();
    release();
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(result.content).toContain(denyReason);
    expect(permissionHook).toHaveBeenCalledOnce();
    expect(cards).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(postHook).not.toHaveBeenCalled();
    expect(lifecycle.mock.calls.filter(([event]) => event === "PostToolUseFailure")).toHaveLength(0);
    expect(lifecycle.mock.calls.find(([event]) => event === "PermissionDenied")).toMatchObject([
      "PermissionDenied", SESSION_ID, "user-keyboard",
      { toolName: "write_probe", denyReason: { source: "tool-executor", reason: denyReason } },
      { cwd: current.root },
    ]);
    const rows = projectedDecisions();
    expect(rows).toContainEqual(expect.objectContaining({
      decision: "deny", toolUseId: "held-hook-refused-write",
      denyReasons: expect.arrayContaining([expect.objectContaining({ reason: denyReason })]),
    }));
    expect(rows.some((row) => row.decision === "ask" && row.toolUseId === "held-hook-refused-write")).toBe(false);
  });

  it("requires the late pause card even when the log sink throws", async () => {
    const current = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    vi.spyOn(console, "log").mockImplementation(() => { throw new Error("sink unavailable"); });
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "held-ask-audit-failed", name: "write_probe", input: { path: join(current.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
    });
    await reached;
    await current.pause();
    release();
    await cardsReached(1, pending);
    expect(execute).not.toHaveBeenCalled();
    approve(cards[0]);
    expect((await pending)[0].is_error).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(current.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it.each(["headless", "unavailable surface"] as const)("denies an automatic write paused during PreToolUse with %s", async (lane) => {
    const current = await subject();
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards } = manualGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "held-unattended-write", name: "write_probe", input: { path: join(current.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({
        additionalDirectories: [current.root], headless: lane === "headless",
        ...(lane === "unavailable surface" ? { approvalSurface: "unavailable" as const } : {}),
      }),
    });
    await reached;
    expect(current.complete).not.toHaveBeenCalled();
    await current.pause();
    release();
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("do not retry");
    expect(execute).not.toHaveBeenCalled();
    expect(cards).toHaveLength(0);
    expect(current.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it("retains a genuine manual approval when sibling reviews pause while its card is pending", async () => {
    const current = await subject();
    current.setLevel("high");
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { hooks, reached, release } = heldPreToolUse();
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, hooks);
    const pending = executor.executeAll([{ id: "held-human-write", name: "write_probe", input: { path: join(current.root, "held.txt") } }], {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
    });
    await reached;
    release();
    await cardsReached(1, pending);
    await current.pause();
    approve(cards[0]);
    const [result] = await pending;
    expect(result.is_error).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(cards).toHaveLength(1);
    expect(current.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  // "sibling run rule": another stage of a template run saves "Allow for this run" while this session's pause card is open. The answer
  // to the pause card stands (pending-answer-policy.ts).
  it.each(["approved", "sibling run rule", "policy changed"] as const)("rechecks a reviewed host permit paused during final routing and keeps its late card normal: %s", async outcome => {
    const f = await subject();
    const command = "printf late-card";
    f.manager.setMode("auto");
    const registry = new ToolRegistry();
    const shell = new BashTool();
    const execute = vi.spyOn(shell, "execute");
    registry.register(shell);
    const mint = vi.spyOn(hostShellPermits, "mintHostShellExecutionPermit");
    const held = heldHandlerFinalizers("late-host-permit", 2);
    const { gate, cards, cardsReached, approve } = manualGate();
    const request = vi.spyOn(gate, "requestAndWait");
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "late-host-permit", name: "bash", input: { command, executionMode: "host", justification: "Read fixture output" } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await held.waits[0].reached;
    expect(held.observed()?.permissionResult).toMatchObject({ decision: "allow", reasonCode: "reviewer-allow" });
    expect(mint.mock.results[0]?.value).toBeDefined();
    expect(cards).toHaveLength(0);
    await f.pause();
    held.waits[0].release();
    await cardsReached(1, pending);
    expect(execute).not.toHaveBeenCalled();
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      approvalCacheKey: expect.any(String),
      evaluationContext: expect.objectContaining({ executionCwd: f.root }),
      hostShellExecutionPermitBinding: expect.any(Object),
    });
    expect(request.mock.calls[0]?.[0].verifiedShellCommand).toBe(held.observed()?.verifiedShellCommand);
    expect(request.mock.calls[0]?.[0].forceExplicit).toBeUndefined();
    expect(request.mock.calls[0]?.[0].durableApprovalRecordAllowed).toBeUndefined();
    expect(cards[0].allowedChoices).toBeUndefined();
    expect(cards[0]).toMatchObject({ exactRecordAllowed: true,
      shellRule: expect.objectContaining({ sessionAllowed: true, persistentAllowed: true, exactRule: `Bash(${command})` }),
    });
    if (outcome === "sibling run rule") {
      registerRunSession("work-board:7#run-a", "sibling-stage-session", { stageId: "build", stageName: "Build", lane: "attended" });
      const before = f.manager.getPolicyEpoch();
      f.manager.addRunRule("sibling-stage-session", "Bash(npm test)");
      expect(f.manager.getPolicyEpoch()).not.toBe(before);
    }
    approve(cards[0]);
    await held.waits[1].reached;
    if (outcome === "policy changed") {
      await f.manager.addRulePersist({ pattern: `Bash(${command})`, action: "deny" }, { kind: "user" });
    }
    held.waits[1].release();
    const [result] = await pending;
    __resetRunGrantsForTest();
    if (outcome !== "policy changed") {
      expect(result.is_error, result.content).toBeUndefined();
      expect(result.content).toContain("late-card");
      expect(execute).toHaveBeenCalledOnce();
      expect(mint).toHaveBeenCalledTimes(2);
    } else {
      expect(result.is_error).toBe(true);
      expect(result.content).toBe("Permission policy changed before execution.");
      expect(execute).not.toHaveBeenCalled();
    }
    expect(cards).toHaveLength(1);
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it.skipIf(process.platform !== "darwin" && process.platform !== "linux")("reauthorizes a late-card Allow whose save loses its route", async () => {
    const f = await subject();
    const platform = process.platform as "darwin" | "linux";
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({
      kind: "os-sandbox", confidence: "verified", platform, reason: "fixture full sandbox",
      confines: { filesystem: true, process: true, network: true },
    });
    setContainerShellSubstrate(platform, { state: "available" });
    f.manager.setConversationShellRoute(SESSION_ID, "host");
    const command = "printf late-save";
    const toolUseId = "late-host-save";
    const registry = new ToolRegistry();
    const shell = new BashTool();
    const execute = vi.spyOn(shell, "execute").mockResolvedValue({ output: "contained fixture", isError: false });
    registry.register(shell);
    const held = heldHandlerFinalizers(toolUseId, 1);
    const { gate, cards, cardsReached, answer } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate);
    const turn = new AbortController();
    const saving = deferred<void>();
    const resumeSave = deferred<void>();
    const write = vi.spyOn(f.manager, "addRulePersist");
    const pending = executor.executeAll([{ id: toolUseId, name: "bash", input: { command } }], {
      sessionId: SESSION_ID, executionCwd: f.root, abortSignal: turn.signal,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    try {
      await Promise.race([held.waits[0].reached, pending.then(() => { throw new Error("Command settled before late admission"); })]);
      expect(held.observed()?.permissionResult).toMatchObject({ decision: "allow", reasonCode: "reviewer-allow" });
      await f.pause();
      held.waits[0].release();
      await cardsReached(1, pending);
      const card = requiredFixture(cards[0]);
      expect(card.commandRoute?.kind).toBe("host");
      const snapshot = requiredFixture(gate.getRequestSnapshot(card.id));
      const plan = planApprovalCardRule(snapshot, { action: "allow", scope: "always" }, {
        decision: "allow", scope: "persistent", displayedVerdictAtApproval: snapshot.verdictAtApproval,
      }, f.manager);
      if (!plan.ok) throw new Error(plan.error);
      expect(gate.stageAllowSave(card.id, async guard => {
        saving.resolve();
        await resumeSave.promise;
        const from = f.manager.getPolicyEpoch();
        const result = await plan.persist(guard);
        return result.ok
          ? { ok: true, store: "rules", from, to: f.manager.getPolicyEpoch(), scope: result.scope }
          : { ok: false, error: result.error };
      })).toBe(true);
      expect(answer(card, "allow-always")).not.toBeNull();
      await Promise.race([saving.promise, pending.then(() => { throw new Error("Command settled before its late save"); })]);
      f.manager.setConversationShellRoute(SESSION_ID, "contained");
      resumeSave.resolve();
      const [result] = await pending;
      expect(result.is_error, result.content).toBeUndefined();
      expect(result.tool_use_id).toBe(toolUseId);
      expect(write).not.toHaveBeenCalled();
      expect(execute.mock.calls.map(([, context]) => context.hostShellExecutionPlan?.sandboxed)).toEqual([true]);
    } finally {
      turn.abort();
      held.waits[0].release();
      resumeSave.resolve();
      try { await pending; } finally {
        __resetActiveSandboxCapabilityForTest();
        __resetContainerShellSubstrateForTest();
        __resetSandboxRequestedAtBootForTest();
      }
    }
  });

  it("mints no late host permit when quit aborts the invocation during surface resolution", async () => {
    const f = await subject();
    f.manager.setMode("auto");
    const registry = new ToolRegistry();
    const shell = new BashTool();
    const execute = vi.spyOn(shell, "execute");
    registry.register(shell);
    const mint = vi.spyOn(hostShellPermits, "mintHostShellExecutionPermit");
    const held = heldHandlerFinalizers("late-host-shutdown", 1);
    const { gate, cards, cardsReached, approve } = manualGate();
    const turn = new AbortController();
    const resolveSurface = userOwnedSurface.resolveUserOwnedSurfaceApproval;
    vi.spyOn(userOwnedSurface, "resolveUserOwnedSurfaceApproval").mockImplementation(async (args) => {
      const resolved = await resolveSurface(args);
      if (cards.length > 0) turn.abort(new HostExitAbortError());
      return resolved;
    });
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "late-host-shutdown", name: "bash", input: { command: "printf late-shutdown", executionMode: "host", justification: "Read fixture output" } }], {
      sessionId: SESSION_ID, executionCwd: f.root, abortSignal: turn.signal,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await held.waits[0].reached;
    expect(mint).toHaveBeenCalledTimes(1);
    await f.pause();
    held.waits[0].release();
    await cardsReached(1, pending);
    approve(cards[0]);
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(turn.signal.aborted).toBe(true);
    expect(mint).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    const rows = projectedDecisions();
    expect(rows.at(-1)).toMatchObject({ decision: "deny", toolUseId: "late-host-shutdown", denyReasons: [{ reason: "host-shutdown" }], trustOrigin: "unknown" });
  });

  it("records a shell preparation failure as the host's deny, never as the rule's allow", async () => {
    const f = await subject();
    const command = "printf prep-failure";
    await f.manager.addRulePersist({ pattern: `Bash(${command})`, action: "allow" }, { kind: "user" });
    const registry = new ToolRegistry();
    const shell = new BashTool();
    const execute = vi.spyOn(shell, "execute");
    registry.register(shell);
    vi.spyOn(preparedShell, "prepareShellInvocation").mockImplementation(() => { throw new Error("snapshot unavailable"); });
    const { gate } = denyingGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const [result] = await executor.executeAll([{ id: "shell-prep-failure", name: "bash", input: { command, executionMode: "host", justification: "Read fixture output" } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ trustOrigin: "llm-tool-arg", additionalDirectories: [f.root] }),
    });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("Shell preparation failed: snapshot unavailable");
    expect(execute).not.toHaveBeenCalled();
    const rows = projectedDecisions()
      .filter(row => row.toolUseId === "shell-prep-failure" && row.decision !== "ask");
    expect(rows).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "unknown" })]);
  });

  // The late card is judged like the main card when only a memory-only allow rule moved the policy: the person's Allow stands also when
  // the policy now allows the call, their Deny stands whatever it says, and a call now denied or asked under a forced card is refused.
  it.each([
    ["allow", "approve", "runs"], ["allow", "deny", "refused"], ["deny", "approve", "refused"], ["forced ask", "approve", "refused"],
  ] as const)("a late card answered across a sibling's run rule, re-checked as %s and answered %s: %s", async (recheck, answer, expected) => {
    const f = await subject();
    const command = "printf late-recheck";
    f.manager.setMode("auto");
    const registry = new ToolRegistry();
    const shell = new BashTool();
    const execute = vi.spyOn(shell, "execute");
    registry.register(shell);
    const held = heldHandlerFinalizers("late-recheck", 2);
    const { gate, cards, cardsReached, approve, deny } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "late-recheck", name: "bash", input: { command, executionMode: "host", justification: "Read fixture output" } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    try {
      await held.waits[0].reached;
      await f.pause();
      held.waits[0].release();
      await cardsReached(1, pending);
      registerRunSession("work-board:7#run-a", "sibling-stage-session", { stageId: "build", stageName: "Build", lane: "attended" });
      f.manager.addRunRule("sibling-stage-session", "Bash(npm test)");
      // What the card's bound check says of the pending call when it is judged.
      const original = f.manager.checkDetailed.bind(f.manager);
      vi.spyOn(f.manager, "checkDetailed").mockImplementation((...args) => {
        const rechecked = original(...args);
        if (recheck === "allow") rechecked.decision = "allow";
        if (recheck === "deny") Object.assign(rechecked, { decision: "deny", reason: "Denied now." });
        if (recheck === "forced ask") rechecked.forceModal = true;
        return rechecked;
      });
      (answer === "approve" ? approve : deny)(cards[0]);
      if (expected === "runs") {
        await held.waits[1].reached;
        held.waits[1].release();
      }
      // An Allow whose question changed is asked again on a new card; its Deny ends the call.
      const reasked = recheck === "forced ask" && answer === "approve";
      if (reasked) {
        await held.waits[1].reached;
        held.waits[1].release();
        await cardsReached(2, pending);
        deny(cards[1]);
      }
      const [result] = await pending;
      if (expected === "runs") {
        expect(result.is_error, result.content).toBeUndefined();
        expect(result.content).toContain("late-recheck");
        expect(execute).toHaveBeenCalledOnce();
      } else {
        expect(result.is_error).toBe(true);
        expect(execute).not.toHaveBeenCalled();
        // A Deny is refused as the person's own answer, by its card's reason; an Allow of a call now denied, by the policy's reason.
        if (answer === "deny" || reasked) expect(result.content).toBe(cards.at(-1)?.reason);
        else expect(result.content).toBe("Denied now.");
      }
      expect(cards).toHaveLength(reasked ? 2 : 1);
    } finally {
      __resetRunGrantsForTest();
    }
  });

  // No host shell receipt stands behind a write tool: only the person's Deny keeps it from running.
  it.each(["deny", "approve"] as const)("a write tool's late card answered %s, re-checked as allow across a sibling's run rule", async (answer) => {
    const f = await subject();
    f.manager.setMode("auto");
    const execute = vi.fn(async () => "late-write");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const held = heldHandlerFinalizers("late-write", 2);
    const { gate, cards, cardsReached, approve, deny } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "late-write", name: "write_probe", input: { path: join(f.root, "late.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    try {
      await held.waits[0].reached;
      await f.pause();
      held.waits[0].release();
      await cardsReached(1, pending);
      registerRunSession("work-board:7#run-a", "sibling-stage-session", { stageId: "build", stageName: "Build", lane: "attended" });
      f.manager.addRunRule("sibling-stage-session", "Bash(npm test)");
      const original = f.manager.recheckPermission.bind(f.manager);
      vi.spyOn(f.manager, "recheckPermission").mockImplementation((result, options) => {
        const rechecked = original(result, options);
        if (options?.acrossMemoryRuleChanges === true) rechecked.decision = "allow";
        return rechecked;
      });
      (answer === "approve" ? approve : deny)(cards[0]);
      if (answer === "approve") {
        await held.waits[1].reached;
        held.waits[1].release();
      }
      const [result] = await pending;
      if (answer === "approve") {
        expect(result.is_error, result.content).toBeUndefined();
        expect(execute).toHaveBeenCalledOnce();
      } else {
        expect(result.is_error).toBe(true);
        expect(execute).not.toHaveBeenCalled();
      }
    } finally {
      __resetRunGrantsForTest();
    }
  });

  it("preserves a rule-issued host permit when the reviewer pauses before the handler", async () => {
    const f = await subject();
    const command = "printf rule-permit";
    await f.manager.addRulePersist({ pattern: `Bash(${command})`, action: "allow" }, { kind: "user" });
    const registry = new ToolRegistry();
    const shell = new BashTool();
    const execute = vi.spyOn(shell, "execute");
    registry.register(shell);
    const held = heldHandlerFinalizers("rule-host-permit", 1);
    const { gate, cards } = denyingGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "rule-host-permit", name: "bash", input: { command, executionMode: "host", justification: "Read fixture output" } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    await held.waits[0].reached;
    expect(held.observed()?.permissionResult).toMatchObject({ decision: "allow", reasonCode: "rule-allow" });
    await f.pause();
    held.waits[0].release();
    const [result] = await pending;
    expect(result.is_error, result.content).toBeUndefined();
    expect(result.content).toContain("rule-permit");
    expect(execute).toHaveBeenCalledOnce();
    expect(cards).toHaveLength(0);
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it("rejects a new deny rule after normal human consent while final routing is held", async () => {
    const f = await subject();
    f.setLevel("high");
    const execute = vi.fn(async () => "must-not-run");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const held = heldHandlerFinalizers("normal-human-policy-race", 1);
    const { gate, cards, cardsReached, approve } = manualGate();
    const executor = new ToolExecutor(registry, undefined, f.manager, undefined, gate, undefined);
    const pending = executor.executeAll([{ id: "normal-human-policy-race", name: "write_probe", input: { path: join(f.root, "approved.txt") } }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ trustOrigin: "llm-tool-arg", additionalDirectories: [f.root] }),
    });
    await cardsReached(1, pending);
    approve(cards[0]);
    await held.waits[0].reached;
    expect(held.observed()?.approvedPolicyEpoch).toBe(f.manager.getPolicyEpoch());
    f.manager.setRules([{ pattern: "write_probe", action: "deny" }]);
    held.waits[0].release();
    const [result] = await pending;
    expect(result.is_error).toBe(true);
    expect(result.content).toBe("Permission policy changed before execution.");
    expect(execute).not.toHaveBeenCalled();
    expect(cards).toHaveLength(1);
    // The policy refused it, so the row carries the invocation's origin, never the answer's.
    expect(projectedDecisions()
      .filter(row => row.toolUseId === "normal-human-policy-race" && row.decision !== "ask"))
      .toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "llm-tool-arg" })]);
  });

  it("counts repeated classification of one invocation once after grant escalation", async () => {
    const previousHome = process.env.AVE_HOME;
    const isolatedHome = resources.makeTmpDir("ave-pause-state-");
    process.env.AVE_HOME = isolatedHome;
    try {
      const current = await subject();
      const tool = new WriteFileTool();
      const execute = vi.spyOn(tool, "execute");
      // An ordinary outside target exercises scope review without the protected home floor.
      const outsideRoot = resources.makeTmpDir("ave-pause-outside-");
      const input = { path: join(outsideRoot, "remembered.txt"), content: "approved" };
      const identity = await approvalIdentityFor(tool, input, current.root);
      expect(identity.approvalMemory).toMatchObject({ kind: "key", scope: { kind: "path", path: input.path } });
      await approvals.recordApproval(tool.name, approvals.canonicalStringify(input), "builtin", {
        scope: "session", sessionId: SESSION_ID, verdictAtApproval: "medium", riskCeilingAtApproval: "medium", nlJustification: null,
        trustOrigin: "user-keyboard", workingDirectoryIdentity: approvals.captureApprovalWorkingDirectory(current.root).identity,
        approvalCacheKey: approvals.approvalCacheKeyIdentity(identity.approvalCacheKey, identity.approvalMemory),
      });
      current.setLevel("high");
      const dispatch = vi.spyOn(current.manager, "dispatchReviewer");
      const registry = new ToolRegistry();
      registry.register(tool);
      const { gate, cards } = denyingGate();
      const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate, undefined);
      const [result] = await executor.executeAll([{ id: "changed-remembered-write", name: tool.name, input: { ...input, content: "changed" } }], {
        sessionId: SESSION_ID, executionCwd: current.root,
        permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
      });
      expect(result.is_error).toBe(true);
      expect(current.complete).not.toHaveBeenCalled();
      expect(cards).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledOnce();
      const initialInput = dispatch.mock.calls[0][1];
      const firstAssessment = await dispatch.mock.results[0].value;
      expect(firstAssessment.outcome).toBe("host-determined");
      const repeated = await current.manager.dispatchReviewer(tool.name, initialInput, undefined, { purpose: "approval-scope" });
      expect(repeated.outcome).toBe("host-determined");
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(dispatch.mock.calls[1][3]).toMatchObject({ purpose: "approval-scope" });
      expect(dispatch.mock.calls[1][1].invocationId).toBe(initialInput.invocationId);
      expect(current.manager.getJudgeBreaker().snapshot(SESSION_ID)).toEqual({ consecutive: 1, total: 1, open: false });
    } finally {
      if (previousHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = previousHome;
    }
  });

  it.each(["before lookup", "during lookup"] as const)("preserves exact approval memory when the reviewer pauses %s", async (timing) => {
    const current = await subject();
    const input = { path: join(current.root, "approved.txt") };
    await remember(current.root, input);
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const { gate, cards } = denyingGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate);
    const options = {
      sessionId: SESSION_ID, executionCwd: current.root,
      permissionContext: userPermissionContext({ additionalDirectories: [current.root] }),
    };
    const [allowed] = await executor.executeAll([{ id: "before-pause", name: "write_probe", input }], options);
    expect(allowed.is_error).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(cards).toHaveLength(0);

    if (timing === "before lookup") await current.pause();
    else {
      const lookup = approvals.lookupApproval;
      let paused = false;
      vi.spyOn(approvals, "lookupApproval").mockImplementation(async (...args) => {
        if (!paused && args[0] === "write_probe" && args[1] === approvals.canonicalStringify(input)) {
          paused = true;
          await current.pause();
        }
        return lookup(...args);
      });
    }
    const [remembered] = await executor.executeAll([{ id: "after-pause", name: "write_probe", input }], options);
    expect(remembered.is_error, remembered.content).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(cards).toHaveLength(0);
    expect(current.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it("keeps other-principal reads once-only before and after the reviewer pauses", async () => {
    const current = await subject();
    const execute = vi.fn(async () => ({ output: "read", isError: false }));
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "read_probe", description: "Read probe", source: "builtin", category: "read",
      isReadOnly: () => true, jsonSchema: { type: "object", properties: {} }, execute,
    }));
    const { gate, cards } = denyingGate();
    const executor = new ToolExecutor(registry, undefined, current.manager, undefined, gate);
    const options = {
      sessionId: SESSION_ID, executionCwd: current.root,
      approvalReasonPrefix: "[Sub-Agent: reader]",
      permissionContext: userPermissionContext({ trustOrigin: "llm-tool-arg", additionalDirectories: [current.root] }),
    };
    const [first] = await executor.executeAll([{ id: "read-before-pause", name: "read_probe", input: {} }], options);
    expect(first.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(cards).toHaveLength(1);
    await current.pause();
    const [blocked] = await executor.executeAll([{ id: "read-after-pause", name: "read_probe", input: {} }], options);
    expect(blocked.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(cards).toHaveLength(2);
    expect(cards[1]).toMatchObject({ toolCategory: "read", });
    expect(cards[1]).toMatchObject({ allowedChoices: ["allow-once", "deny-once"], requireExplicit: true });
  });

  it("propagates a fresh memory review's missing-engine contract error", async () => {
    const current = await subject();
    const path = join(current.root, "scoped.txt");
    const memory: ApprovalMemory = { kind: "key", key: "write-scope", scope: { kind: "path", path } };
    await remember(current.root, { path, content: "approved" }, memory);
    const unwired = new PermissionManager(join(current.root, "unwired.json"));
    await expect(memoryReview(current, { path, content: "new" }, memory, unwired)).rejects.toBeInstanceOf(JudgeContractError);
  });

  it("still performs fresh memory review when the log sink throws", async () => {
    const current = await subject();
    const path = join(current.root, "scoped.txt");
    const memory: ApprovalMemory = { kind: "key", key: "write-scope", scope: { kind: "path", path } };
    await remember(current.root, { path, content: "approved" }, memory);
    await current.review({ path: join(current.root, "seed.txt") });
    const dispatch = vi.spyOn(current.manager, "dispatchReviewer");
    vi.spyOn(console, "log").mockImplementation(() => { throw new Error("sink unavailable"); });
    await expect(memoryReview(current, { path, content: "new" }, memory)).resolves.toBeDefined();
    expect(dispatch).toHaveBeenCalled();
  });
});
