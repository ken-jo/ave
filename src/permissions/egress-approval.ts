// Egress scopes must be among those offered by the gate; terminal asks stay in the owning window/tab. Grants belong to the egress store, never user-decision memory.
import { isDirectRuleAsk } from "./decision-pipeline.js";
import { bindPendingAnswerRequest, openPendingAnswerCard, type PendingAnswerCard, personAnswerStands, saveStandingAnswerRule } from "./pending-answer-policy.js";
import type { NetworkPermissionEvaluation, NetworkRuleScope, PermissionManager } from "./permission-manager.js";
import type { EgressGrantScope } from "../shared/egress-grant-scopes.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { NO_APPROVER_MESSAGE } from "./decision-pipeline.js";
import { remoteControllerOriginOf } from "../shared/chat-origin.js";
import { errorMessage } from "../shared/error-message.js";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { canonicalRuleSpecifier } from "./rules/rule-specifier.js";
import {
  admitApprovalAnswer,
  type AnsweredRecord,
  approvalFailureKind,
  type ApprovalGate,
  isHostApprovalControllerRevoked,
} from "./approval-gate.js";
import type { EgressApprovalAnswer, EgressApprovalRequester, ShellNetworkPermissionEvaluator } from "./egress-ask.js";

// The exact host rule for one destination, or null for an address literal, which the host grammar does not name. A canonical host name that does not parse is a contract violation and throws.
function exactNetworkRule(host: string, port: number): string | null {
  if (isIP(host) !== 0) return null;
  return canonicalRuleSpecifier(`Network(${host}:${port})`);
}

// The tool name a terminal tab's egress ask carries on the gate (its audit rows and card).
const TERMINAL_EGRESS_TOOL_NAME = "terminal";

export const EGRESS_APPROVAL_DENY_REASONS = {
  denied: "denied by the user",
  timeout: "network approval timed out",
  rejected: "network approval answer was rejected",
  cancelled: "network approval was cancelled",
} as const;

export function createShellNetworkPermissionEvaluator(manager?: PermissionManager): ShellNetworkPermissionEvaluator {
  return async (request) => {
    if (!manager) throw new Error("Shell egress requires a permission manager");
    const cwd = request.context.workspaceRoot ?? process.cwd();
    await manager.ensureProjectRulesLoaded(cwd);
    const ruleScopes: NetworkRuleScope[] = [];
    if (request.scopes.includes("always")) ruleScopes.push("user");
    if (request.scopes.includes("project")) ruleScopes.push("project");
    if (request.scopes.includes("session")) ruleScopes.push("session");
    const destination = { ...request.destination, source: "builtin" as const, network: request.network, ruleScopes };
    const context = {
      ...request.context.permissionContext,
      headless: request.context.headless === true || request.context.approvalSurface === "unavailable",
      approvalSurface: request.context.approvalSurface,
      ownerUnattended: request.context.ownerUnattended ?? request.context.permissionContext?.ownerUnattended,
      projectRulesCwd: cwd, sessionId: request.context.sessionId,
    };
    const snapshot = (evaluated: NetworkPermissionEvaluation, rememberedGrant: EgressGrantScope | undefined) => {
      const permission = rememberedGrant === undefined ? evaluated.permission
        : manager.resolveRememberedPermission(evaluated.permission, "An existing destination grant covers this exact connection.");
      if (!permission.pipelineRequest) throw new Error("Network permission request has no normalized evidence");
      const { reviewer: _reviewer, ...identity } = permission.pipelineRequest;
      return { ...evaluated, permission, reasonKey: permission.reasonCode ?? evaluated.reasonKey,
        policyEpoch: manager.getPolicyEpoch(), policyContextEpoch: manager.getPolicyContextEpoch(), approvalIdentity: canonicalStringify(identity) };
    };
    const evaluated = await manager.checkNetworkPermission(destination, context);
    return {
      ...snapshot(evaluated, request.rememberedGrant),
      recheck: (rememberedGrant, approvalSurface) => snapshot(manager.checkLoadedNetworkPermission(destination, {
        ...context, approvalSurface, headless: request.context.headless === true || approvalSurface === "unavailable",
      }), rememberedGrant),
    };
  };
}

export function createApprovalGateEgressRequester(
  gate: Pick<ApprovalGate, "requestAndWait"> & Partial<Pick<ApprovalGate, "allowsPolicyTransition" | "recordStaleAnswer" | "commitStagedAllowSaves">>,
  permissionManager?: PermissionManager,
): EgressApprovalRequester {
  const evaluateShellPermission = createShellNetworkPermissionEvaluator(permissionManager);
  return async (request): Promise<EgressApprovalAnswer> => {
    const requestId = randomUUID();
    const { host, port } = request.destination;
    const terminal = request.origin === "terminal";
    // A confined terminal retains its incarnation identity while delivery follows its registered conversation owner.
    const toolName = terminal ? TERMINAL_EGRESS_TOOL_NAME : request.toolName;
    let reviewerVerdict;
    let forced = false;
    let directAsk = false;
    let card: PendingAnswerCard | undefined;
    let recheckedRule: NetworkPermissionEvaluation["rule"];
    if (request.origin === "shell") {
      if (!permissionManager) throw new Error("Shell egress requires a permission manager");
      const cwd = request.workspaceRoot ?? process.cwd();
      const headless = request.headless === true || request.approvalSurface === "unavailable";
      const evaluated = request.evaluation ?? await evaluateShellPermission({ destination: request.destination, network: request.network, scopes: request.scopes,
        context: { sessionId: request.sessionId, workspaceRoot: request.workspaceRoot, headless: request.headless,
          ownerUnattended: request.ownerUnattended, approvalSurface: request.approvalSurface ?? (headless ? "unavailable" : "interactive"),
          permissionContext: request.permissionContext, onNoApprover: request.onNoApprover } });
      if (evaluated.destination.host !== host || evaluated.destination.port !== port) throw new Error("Network permission destination changed");
      let permission = evaluated.permission;
      directAsk = isDirectRuleAsk(permission.reasonCode);
      forced = permission.forceModal === true || directAsk;
      if (permission.reviewer && permission.decision === "ask" && !permission.forceModal) {
        const review = await permissionManager.dispatchReviewer("sandbox_network", {
          permissionDecision: permission,
          invocationId: requestId,
          source: "builtin", category: "network", pathFields: [],
          finalInput: { url: `https://${host.includes(":") ? `[${host}]` : host}:${port}/`, network: request.network },
          executionCwd: cwd, allowedDirectories: [cwd], sensitivePathsAdjacent: [],
          trustOrigin: "llm-tool-arg",
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        }, undefined, { lane: permission.reviewer.route, ...(request.abortSignal ? { abortSignal: request.abortSignal } : {}) });
        permission = permissionManager.resolveReviewedPermission(permission, review);
        reviewerVerdict = review.verdict;
      }
      if (permission.decision === "allow" && request.scopes.includes("once")) return { allow: true, scope: "once", oneConnection: true };
      if (permission.decision === "deny") {
        if (permission.reasonCode === "no-approver" || permission.reasonCode === "rule-ask-no-approver") request.onNoApprover?.();
        return { allow: false, reason: permission.reason };
      }
      if (headless) { request.onNoApprover?.(); return { allow: false, reason: NO_APPROVER_MESSAGE }; }
      const recheckDestination = () => {
        const current = evaluated.recheck(undefined, request.approvalSurface ?? "interactive");
        recheckedRule = current.rule;
        return current.permission;
      };
      card = openPendingAnswerCard(permissionManager, evaluated.permission, recheckDestination, "stale-refused", {
        gate, requestId, action: `egress:${requestId}`, uses: ["rule-save"],
        epochs: { epoch: evaluated.policyEpoch, contextEpoch: evaluated.policyContextEpoch },
      });
    }
    const remoteControllerAuthority = terminal ? undefined : request.permissionContext?.remoteControllerAuthority;
    const decision = await gate.requestAndWait(bindPendingAnswerRequest({
      id: requestId,
      category: "tool",
      kind: "egress-host",
      toolName,
      toolCategory: "network",
      ...(reviewerVerdict === undefined ? {} : { reviewerVerdict }),
      args: terminal ? { host, port, tabId: request.tabId } : { host, port },
      reason: (terminal
        ? `A command in an isolated conversation terminal wants to connect to ${host}:${port}.`
        : `The sandboxed ${request.toolName} command wants to connect to ${host}:${port}.`),
      createdAt: Date.now(),
      allowedChoices: ["allow-once", "deny-once"],
      // A grant is recorded by the egress grant store, never as a user-approval-store record, and the card must be answered by a person.
      durableApprovalRecordAllowed: false,
      forceExplicit: true,
      ...(!terminal ? { ownerUnattended: request.ownerUnattended, toolApprovalWait: request.toolApprovalWait } : {}),
      ...(remoteControllerAuthority === undefined ? {} : {
        remoteControllerAuthority,
        remoteControllerOrigin: remoteControllerOriginOf(remoteControllerAuthority),
        trustOrigin: remoteControllerAuthority.kind === "tailnet-controller" ? "tailnet-surface" : "platform-bridge",
      }),
      egressHost: {
        host,
        port,
        scopes: forced ? ["once"] : [...request.scopes],
        network: request.network,
        // Host rules are shell-origin; a terminal tab's connections are decided by its grants alone.
        rule: terminal || directAsk ? null : exactNetworkRule(host, port),
        ...(terminal ? { terminalTabId: request.tabId } : {}),
        ...(!terminal && !forced && request.scopes.includes("project") && request.workspaceRoot !== undefined ? { projectCwd: request.workspaceRoot } : {}),
      },
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      ...(request.abortSignal === undefined ? {} : { abortSignal: request.abortSignal }),
    }, card));
    let answer: AnsweredRecord | undefined;
    try {
      answer = admitApprovalAnswer(decision, { requestId, toolName, toolUseId: undefined });
    } catch (error) {
      return { allow: false, reason: errorMessage(error), recheckRefusal: { kind: "recheck-failed" } };
    }
    if (isHostApprovalControllerRevoked(decision)) {
      return { allow: false, outcome: "controller-revoked" };
    }
    const outcome = approvalFailureKind(decision);
    if (outcome === "unavailable") {
      if (!terminal) request.onNoApprover?.();
      return { allow: false, reason: NO_APPROVER_MESSAGE, settledRefusal: true };
    }
    if ((answer?.choice === "allow-once" || directAsk && answer?.choice === "allow-session") && decision.egressScope !== undefined && request.scopes.includes(decision.egressScope)) {
      if (forced && decision.egressScope !== "once") return { allow: false, reason: "A forced network approval is valid for one connection only." };
      if (!terminal) {
        if (request.abortSignal?.aborted) return { allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.cancelled };
        if (card === undefined || !personAnswerStands(card, decision)) {
          const verdict = card?.verdict;
          if (verdict?.kind === "recheck-failed") {
            return { allow: false, reason: verdict.reason, recheckRefusal: { kind: verdict.kind } };
          }
          if (verdict?.kind === "denied") {
            return { allow: false, reason: verdict.fresh.reason, recheckRefusal: { kind: verdict.kind, rule: recheckedRule } };
          }
          return { allow: false, reason: "Permission policy changed during network approval." };
        }
        const { refusal } = await saveStandingAnswerRule(card, decision);
        if (refusal !== undefined) return { allow: false, reason: refusal };
      }
      return { allow: true, scope: decision.egressScope, ...(forced ? { oneConnection: true as const } : {}) };
    }
    if (outcome === "expired") return { allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.timeout, settledRefusal: true };
    if (outcome === "cancelled") {
      const interrupted = request.abortSignal?.aborted && decision.rememberPattern === undefined;
      return { allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.cancelled, ...(interrupted ? {} : { settledRefusal: true }) };
    }
    if (outcome === "denied") return { allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.denied, humanDenied: true };
    return { allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.rejected, ...(outcome === "rejected" ? { settledRefusal: true } : {}) };
  };
}
