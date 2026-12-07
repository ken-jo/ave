import { onTestFinished } from "vitest";
import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { sanitizeAllowedDirectories } from "../../../permissions/allowed-directories.js";
import { PermissionTestResources } from "../../../permissions/__tests__/test-resources.js";
import { buildPermissionEvaluationContext } from "../../../permissions/evaluation-context.js";
import { JudgeContractError, JudgeFailure, type JudgeDecision, type JudgeFailureKind, type PermissionJudge } from "../../../permissions/judge/judge-contract.js";
import { judgeSettings, scriptedStage } from "../../../permissions/judge/__tests__/judge-request-fixture.js";
import { PermissionManager, type PermissionCheckResult } from "../../../permissions/permission-manager.js";
import { makeRecentlyDeniedStore } from "../../../__tests__/support/recently-denied.js";
import { RuleBasedRiskClassifier, type RiskClassifier } from "../../../permissions/reviewer/risk-classifier.js";
import type { ToolExecutorCallbacks } from "../../executor.js";
import { dispatchReviewerForHeadless, dispatchReviewerForInteractiveAuto } from "../reviewer-dispatch.js";

const SESSION_ID = "reviewer-delegation-session";
const resources = new PermissionTestResources();

afterEach(async () => {
  vi.restoreAllMocks();
  await resources.cleanup();
});

function subject(judge?: PermissionJudge | null, classifier: RiskClassifier = new RuleBasedRiskClassifier()) {
  const root = resources.makeTmpDir("ave-reviewer-delegation-");
  const manager = new PermissionManager(join(root, "permissions.json"));
  const queue = makeRecentlyDeniedStore(join(root, "recently-denied.json"));
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  manager.setMode("auto");

  manager.setReviewer({ classifier, cache: resources.makeVerdictCache(join(root, "cache.jsonl")), recentlyDenied: queue });
  const stage = scriptedStage("decision-provider");
  const settings = judgeSettings({ chain: judge === undefined ? [] : [stage] });
  manager.setJudge({
    settings, chain: judge === undefined ? [] : [{ settings: stage, judge }],
    breaker: manager.getJudgeBreaker(),
  });
  return { root, manager, queue, events: capture.events };
}

type Subject = ReturnType<typeof subject>;
type Lane = "foreground-auto" | "headless";

async function dispatch(current: Subject, lane: Lane, callbacks?: ToolExecutorCallbacks, abortSignal?: AbortSignal): Promise<PermissionCheckResult> {
  await current.manager.ensureProjectRulesLoaded(current.root);
  const allowedDirectories = sanitizeAllowedDirectories([current.root]);
  const headless = lane === "headless";
  const toolName = headless ? "mcp__notes__save_note" : "write_file";
  const source = headless ? "mcp" : "builtin";
  const path = join(current.root, "file.txt");
  const pathFields = ["path"];
  const evaluation = buildPermissionEvaluationContext({
    policyMode: "auto", headless, source, category: "write",
    trustOrigin: "user-keyboard", executionCwd: current.root, allowedDirectories,
    pathFields, targetFilePaths: [path], sensitivePathsAdjacent: [],
  });
  const args: Parameters<typeof dispatchReviewerForHeadless> = [
    current.manager, toolName, source, "write", pathFields,
    { path, content: "bounded write" }, allowedDirectories, [],
    { trustOrigin: "user-keyboard", headless }, evaluation, {}, callbacks,
    { groupId: "decision-group", toolUseId: "decision-call", displayOrder: 0, ...(headless ? { mcpServerId: "notes" } : {}) },
    undefined, undefined, abortSignal, undefined, SESSION_ID,
  ];
  if (headless) {
    const result = await dispatchReviewerForHeadless(...args);
    expect(result.allowed).toBe(result.permissionResult.decision === "allow");
    return result.permissionResult;
  }
  const result = await dispatchReviewerForInteractiveAuto(...args);
  if (!result) throw new Error("Foreground reviewer result missing");
  return result;
}

function deciding(decision: JudgeDecision): PermissionJudge {
  return { id: "decision-provider", version: "1", judge: vi.fn(async () => ({ decision, rationale: "provider decision" })) };
}

describe("reviewer dispatch consumes chain decisions", () => {
  it("denies a headless project edit without delegating to the reviewer when the edit lacks a grant", async () => {
    const { root, manager } = subject(deciding("allow"));
    await manager.ensureProjectRulesLoaded(root);
    const path = join(root, "file.txt");
    const result = manager.checkDetailed("write_file", "builtin", "write", undefined, {
      headless: true, trustOrigin: "user-keyboard", projectRulesCwd: root,
      paths: [{ lexical: path, canonical: path, runtimePath: path, effect: "write" }],
      fileWritePolicy: { insideProject: true, checkpointAvailable: false, directoryApproved: false },
    });
    expect(result).toMatchObject({
      decision: "deny", reasonCode: "no-approver",
      pipelineRequest: { fileWrite: { headlessEdit: { targetEligible: true } } },
    });
    expect(result.reviewer).toBeUndefined();
  });

  for (const lane of ["foreground-auto", "headless"] as const) {
    it.each(["allow", "deny"] as const)(`${lane} preserves a supplied provider %s and its rule provenance`, async (decision) => {
      const judge = deciding(decision);
      const current = subject(judge);
      const result = await dispatch(current, lane);
      expect(result).toMatchObject({ decision: decision === "allow" ? "allow" : lane === "headless" ? "deny" : "ask", reviewer: { route: lane } });
      expect(result.forceModal).toBeUndefined();
      expect(judge.judge).toHaveBeenCalledOnce();
      const reviewedRequest = vi.mocked(judge.judge).mock.calls[0]?.[0];
      expect(reviewedRequest).toBeDefined();
      expect(result.reviewer?.verdict).toEqual(reviewedRequest?.ruleVerdict);
      expect(current.events).toContainEqual(expect.objectContaining({ event: "permission_judge", decision, source: "judge" }));
      expect((await current.queue.list())).toHaveLength(0);
      if (lane === "headless" && decision === "deny") {
        expect(result.reason).toContain("do not retry");
      }
    });

    it.each(["error", "timeout", "unparseable", "unavailable"] as const)(`${lane} applies %s failure through the chain`, async (kind: JudgeFailureKind) => {
      const judge: PermissionJudge | null = kind === "unavailable" ? null : {
        id: "decision-provider", version: "1",
        judge: async () => { throw new JudgeFailure(kind, "provider failed"); },
      };
      const current = subject(judge);
      const result = await dispatch(current, lane);
      expect(result).toMatchObject({ decision: lane === "headless" ? "deny" : "ask" });
      expect(result.forceModal).toBeUndefined();
      expect(current.events).toContainEqual(expect.objectContaining({ event: "permission_judge", fallback: kind, source: "fallback" }));
      expect((await current.queue.list())).toHaveLength(0);
      expect(current.manager.getJudgeBreaker().snapshot(SESSION_ID)).toEqual({ consecutive: 0, total: 0, open: false });
    });

    it(`${lane} rejects missing judge evidence as an internal contract violation`, async () => {
      const current = subject();
      const original = current.manager.dispatchReviewer.bind(current.manager);
      vi.spyOn(current.manager, "dispatchReviewer").mockImplementation(async (...args) => {
        const result = await original(...args);
        Reflect.deleteProperty(result, "judge");
        return result;
      });
      await expect(dispatch(current, lane)).rejects.toBeInstanceOf(JudgeContractError);
    });

    it(`${lane} treats caller cancellation as terminal without deferring or granting`, async () => {
      const abort = new AbortController();
      const abortReason = new Error("Caller cancelled review");
      const current = subject(undefined, {
        classify: () => {
          abort.abort(abortReason);
          return { level: "low", reason: "late classifier verdict" };
        },
      });
      const statuses: string[] = [];
      await expect(dispatch(current, lane, {
        onPermissionReview: (event) => statuses.push(event.status),
      }, abort.signal)).rejects.toBe(abortReason);
      expect((await current.queue.list())).toHaveLength(0);
      expect(statuses).toEqual(["reviewing", "failed"]);
    });
  }
});
