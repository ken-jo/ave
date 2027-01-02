import { nobodyToAsk, startedOnCommandLine } from "../shared/turn-start.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { PermissionCheckResult, PermissionManager } from "../permissions/permission-manager.js";
import { admitApprovalAnswer, approvalReasonFields, hostApprovalDenialReason, type AnsweredRecord, type ApprovalDecision, type ApprovalGate, type ApprovalPort } from "../permissions/approval-gate.js";
import { errorMessage } from "../shared/error-message.js";
import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession, remoteControllerOriginOf } from "../shared/chat-origin.js";
import { getHostShellExecutionPlan, waitForShellRouteSettled } from "../permissions/sandbox-capability.js";
import { getHostShellExecutionPlanAuditProjection, isOrdinaryHostShellPlan, type HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { canonicalizePathForMatch, caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { isPathWithin } from "../plugins/plugin-storage-containment.js";
import { buildHostShellExecutionPermitBinding, createShellApprovalDirectory, mintHostShellExecutionPermit, consumeHostShellExecutionPermit } from "../permissions/host-shell-execution-permit.js";
import { assertWindowsExtensionStartIntegrity } from "../permissions/windows-extension-start-integrity.js";
import { captureShellWorkingDirectoryIdentity, matchesShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { buildPermissionEvaluationContext } from "../permissions/evaluation-context.js";
import { HEADLESS_HOST_RULE_REASON_CODE, offersFloorSessionAllow } from "../permissions/decision-pipeline.js";
import { bindPendingAnswerRequest, openPendingAnswerCard, personAnswerStands, saveStandingAnswerRule, toolUseAction, type StandingAnswer } from "../permissions/pending-answer-policy.js";
import { t } from "../i18n/index.js";
import { shellQuote } from "../lib/shell-resolver.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { isSameHooksDir } from "./hook-discovery.js";
import type { RunnableHook } from "./script-hook-runner.js";
import type { ScriptHookInvocationResult, ScriptHookStdin } from "./script-hook-types.js";
import { DEFAULT_HOOK_TIMEOUT_MS } from "./script-hook-types.js";
import { ownerAway, turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { platformHost } from "../main/platform-host.js";

export type HookCommandAuthorizer = (
  hook: RunnableHook,
  payload: ScriptHookStdin,
  cwd: string,
  projectDir?: string,
  attachWorkingDirectory?: (cwd: string, dispose: () => void) => void,
) => Promise<{ decision: "allow" | "deny"; reason: string; plan?: HostShellExecutionPlan; assertAllowed?: () => void;
  refreshAllowed?: () => Promise<void>; spendHostPermit?: () => void } &
  Pick<ScriptHookInvocationResult, "commandAdmissionFailure">>;

/** The program of the command, or its first argument, is a file the person reviewed with this hook, and lies in the hook's folder. */
function startsReviewedFile(hook: RunnableHook, folder: string): boolean {
  return withLocalityDecision(() => {
    const physical = (path: string) => caseFoldForMatch(canonicalizePathForMatch(resolve(folder, expandLeadingTilde(path))));
    const reviewed = new Set((hook.fileDependencies ?? []).map(physical));
    return hook.command.slice(0, 2).some((word) => reviewed.has(physical(word)) && isPathWithin(physical(folder), physical(word)));
  });
}

// Enrollment supplies executable identity; the shared pipeline supplies authority.
export function createHookCommandAuthorizer(deps: {
  permissionManager: Pick<PermissionManager, "ensurePermissionRulesLoaded" | "ensureProjectRulesLoaded" | "checkDetailed" | "dispatchReviewer" | "resolveReviewedPermission" | "getPolicyEpoch" | "getPolicyContextEpoch" | "getMode">;
  approvalGate: Pick<ApprovalPort, "requestAndWait"> & Partial<Pick<ApprovalGate, "allowsPolicyTransition" | "recordStaleAnswer" | "commitStagedAllowSaves" | "hasToolApprovalRecipient" | "hasPageRecipient">>;
}): HookCommandAuthorizer {
  return async (hook, payload, cwd, projectDir = cwd, attachWorkingDirectory) => {
    const command = hook.command.map(expandLeadingTilde).map(shellQuote).join(" ");
    const turnPolicy = turnExtensionPolicyContext.getStore();
    const abortSignal = turnPolicy?.abortSignal;
    const remoteControllerAuthority = turnPolicy?.remoteControllerAuthority;
    const controllerCurrent = () => isRemoteControllerBoundToSession(remoteControllerAuthority, payload.sessionId);
    if (!await refreshRemoteControllerBoundToSession(remoteControllerAuthority, payload.sessionId) || !controllerCurrent()) return { decision: "deny", reason: "Remote controller authority was revoked or is not bound to this session" };
    if (abortSignal?.aborted) return { decision: "deny", reason: "Hook command was cancelled" };
    if (turnPolicy?.allowExternalHooks === false) return { decision: "deny", reason: "External hooks are disabled for this turn" };
    const cwdIdentity = captureShellWorkingDirectoryIdentity(cwd);
    if (!cwdIdentity) return { decision: "deny", reason: "Hook working directory is unavailable" };
    // Tree U3: a pending container start check holds the hook; past the bound its blocked plan is refused below.
    await waitForShellRouteSettled(abortSignal);
    const plan = getHostShellExecutionPlan("default", "hook");
    const projectRulesCwd = projectDir === cwd ? cwdIdentity.realpath : projectDir;
    if (plan.mode === "plain") await deps.permissionManager.ensurePermissionRulesLoaded(projectRulesCwd);
    else await deps.permissionManager.ensureProjectRulesLoaded(projectRulesCwd);
    const noApprover = () => nobodyToAsk(turnPolicy) ||
      (isOrdinaryHostShellPlan(plan) && turnPolicy?.autonomousHostCommands === true) ||
      (deps.approvalGate.hasToolApprovalRecipient?.(payload.sessionId) === false
        && (ownerAway(turnPolicy?.start) || deps.approvalGate.hasPageRecipient?.(payload.sessionId) !== true));
    if (plan.mode === "plain" && projectRulesCwd !== cwdIdentity.realpath && noApprover()) {
      await deps.permissionManager.ensureProjectRulesLoaded(cwdIdentity.realpath);
    }
    // No tool reads the folder of the person's hooks; the start of a reviewed hook from there does. A plugin's hook has a folder of its own.
    const inHookFolder = !hook.pluginOwner && !hook.confinement && isSameHooksDir(cwd);
    const args = { command, cwd, timeoutSeconds: Math.ceil((hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS) / 1000),
      ...(hook.env ? { env: { ...hook.env } } : {}) };
    const context = {
      invocationSubject: { ...args, hook: hook.id, event: payload.hookType }, invocationCwd: cwd,
      ruleSubject: { kind: "shell", dialect: "bash", command, cwd },
      get projectRulesCwd() { return plan.mode === "plain" && noApprover() ? cwdIdentity.realpath : projectRulesCwd; },
      hostShellCwdIdentity: cwdIdentity,
      ...(inHookFolder ? { hookStartFolder: cwd } : {}),
      sessionId: payload.sessionId,
      get headless() { return plan.mode === "plain" ? noApprover() : turnPolicy?.headless; },
      start: turnPolicy?.start,
      get approvalSurface() { return turnPolicy?.approvalSurface; },
      remoteControllerAuthority: turnPolicy?.remoteControllerAuthority,
      floor: turnPolicy?.floor,
      // The manager replaces this with the restart notice for a helper-unavailable plan.
      ...(plan.mode === "blocked" ? { admissionDenial: { code: "shell-execution-unavailable", reason: "Host shell execution is blocked" } } : {}),
      hostShellExecutionPlan: plan,
      shellExecution: { runsSandboxed: plan.sandboxed },
    } as const;
    const initial = deps.permissionManager.checkDetailed("bash", "builtin", "shell", turnPolicy?.overlayTriggerOrigin, context, { signal: abortSignal });
    let result = "pending" in initial ? await initial.pending : initial;
    const original = result;
    const check = () => deps.permissionManager.checkDetailed("bash", "builtin", "shell", turnPolicy?.overlayTriggerOrigin, context, { recheck: original });
    if (abortSignal?.aborted) return { decision: "deny", reason: "Hook command was cancelled" };
    if (result.decision === "deny") return { decision: "deny", reason: result.reason };
    const effectIdentity = (permission: PermissionCheckResult): string => JSON.stringify({
      paths: permission.pipelineRequest?.paths, floor: permission.pipelineRequest?.floor,
      secretRead: permission.pipelineRequest?.secretRead, shell: permission.pipelineRequest?.shell,
    });
    const requestedEffect = effectIdentity(result);
    const id = randomUUID();
    const trustOrigin = payload.trustOrigin === "unknown" ? "llm-tool-arg" : payload.trustOrigin;
    const evaluationContext = buildPermissionEvaluationContext({
      policyMode: result.pipelineRequest?.mode ?? deps.permissionManager.getMode(),
      headless: result.pipelineRequest?.headless === true,
      source: "builtin", category: "shell", trustOrigin, executionCwd: cwd,
      allowedDirectories: [projectDir], pathFields: [], targetFilePaths: [], sensitivePathsAdjacent: [],
    });
    // The isolated start of the person's own reviewed hook asks nothing: the runner checks its content again right before the start.
    // Only the question every command gets falls away; a rule, a floor, a write, a secret file and a start nobody could answer keep theirs.
    const isReviewedStart = ({ decision, reasonCode, forceModal, pipelineRequest: request }: PermissionCheckResult): boolean =>
      decision === "ask" && inHookFolder && plan.sandboxed && !forceModal && (reasonCode === "shell-approval" || reasonCode === "review-required")
      && request !== undefined && !request.headless && !request.secretRead && request.shell?.destructive === false
      && request.paths?.every((path) => path.effect === "read") === true && startsReviewedFile(hook, cwd);
    const reviewedStart = isReviewedStart(result);
    if (result.reviewer && !reviewedStart) {
      const review = await deps.permissionManager.dispatchReviewer("bash", {
        invocationId: id, sessionId: payload.sessionId, source: "builtin", category: "shell", pathFields: [],
        finalInput: args, executionCwd: cwd, allowedDirectories: [projectDir], sensitivePathsAdjacent: [],
        trustOrigin, permissionDecision: result, evaluationContext, hostShellExecutionPlan: plan,
      }, { hookId: hook.id, event: payload.hookType }, { lane: result.reviewer.route, abortSignal });
      result = await deps.permissionManager.resolveReviewedPermission(result, review, { signal: abortSignal });
    }
    if (abortSignal?.aborted) return { decision: "deny", reason: "Hook command was cancelled" };
    if (result.decision === "deny") return { decision: "deny", reason: result.reason };
    const binding = withLocalityDecision(() => {
      const candidate = buildHostShellExecutionPermitBinding({
        plan, toolName: "bash", toolUseId: id, rawInput: args, executionCwd: cwd, extraAllowedDirectories: [],
      });
      return candidate?.cwdIdentity && matchesShellWorkingDirectoryIdentity(cwd, cwdIdentity) ? candidate : undefined;
    });
    if (binding === undefined) {
      return { decision: "deny", reason: "Hook working directory changed during approval" };
    }
    const directory = createShellApprovalDirectory(binding);
    let transferred = false;
    try {
    let approval: ApprovalDecision | undefined;
    const asksPerson = result.decision === "ask" && !reviewedStart;
    const assertIntegrity = () => assertWindowsExtensionStartIntegrity("ordinary-host");
    if (asksPerson) assertIntegrity();
    const card = asksPerson ? openPendingAnswerCard(deps.permissionManager, result, () => {
      assertIntegrity();
      return check();
    }, "stale-refused",
      { gate: deps.approvalGate, requestId: id, action: toolUseAction(id), uses: ["rule-save", "shell-permit", "shell-policy"] }) : undefined;
    const opened = card?.epochs;
    let answer: StandingAnswer | undefined;
    if (asksPerson) {
      const executionPlan = getHostShellExecutionPlanAuditProjection(plan);
      approval = await deps.approvalGate.requestAndWait(bindPendingAnswerRequest({
        id, category: "tool", toolName: "bash", toolCategory: "shell",
        args: { ...args, hook: hook.id, event: payload.hookType }, reason: result.reason,
        ...approvalReasonFields(result, { fileTarget: false, shell: true, commandText: args }),
        source: "builtin", createdAt: Date.now(), sessionId: payload.sessionId, trustOrigin: payload.trustOrigin,
        evaluationContext, ownerUnattended: startedOnCommandLine(turnPolicy?.start), abortSignal,
        remoteControllerAuthority, remoteControllerOrigin: remoteControllerOriginOf(remoteControllerAuthority),
        reviewerVerdict: result.reviewer?.verdict, reviewerOutcome: result.reviewer?.outcome,
        reviewerApprovalBasis: result.reviewer?.approvalBasis,
        ...(result.forceModal ? { forceExplicit: true, allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false,
          ...(opened !== undefined && offersFloorSessionAllow(result) ? { floorSessionAllowed: true as const, floorSessionPolicyEpoch: opened.epoch } : {}) } : {}),
        executionPlan, commandRoute: executionPlan.route,
        processCwd: { directory },
        ...(plan.requiresExplicitUserApproval ? { hostShellExecutionPermitBinding: binding } : {}),
      }, card));
      let admitted: AnsweredRecord | undefined;
      try {
        admitted = admitApprovalAnswer(approval, { requestId: id, toolName: "bash", toolUseId: undefined });
      } catch (error) {
        return { decision: "deny", reason: errorMessage(error), commandAdmissionFailure: "recheck-failed" };
      }
      if (admitted?.decision !== "allow") {
        return { decision: "deny", reason: hostApprovalDenialReason(approval)
          ?? (admitted?.decision === "deny" ? "user denied hook command" : "approval rejected by host") };
      }
      if (abortSignal?.aborted) return { decision: "deny", reason: "Hook command was cancelled" };
    }
    if (!await refreshRemoteControllerBoundToSession(remoteControllerAuthority, payload.sessionId) || !controllerCurrent()) return { decision: "deny", reason: "Remote controller authority was revoked or is not bound to this session" };
    let current: PermissionCheckResult;
    if (card && approval) {
      personAnswerStands(card, approval);
      const verdict = card.verdict ?? { kind: "policy-changed" as const };
      if (verdict.kind === "recheck-failed") return { decision: "deny", reason: verdict.reason, commandAdmissionFailure: verdict.kind };
      if (!("fresh" in verdict)) {
        return { decision: "deny", reason: "Permission policy changed while approval was pending" };
      }
      current = verdict.fresh;
      if (verdict.kind === "denied") return { decision: "deny", reason: current.reason };
      if (verdict.kind === "stale") return { decision: "deny", reason: t("be_executor.answerQuestionChanged") };
      answer = verdict.proof;
    } else {
      current = check();
      if (current.decision === "deny") return { decision: "deny", reason: current.reason };
      if (reviewedStart && current.decision === "ask" && !isReviewedStart(current)) return { decision: "deny", reason: t("be_executor.answerQuestionChanged") };
    }
    if (effectIdentity(current) !== requestedEffect) return { decision: "deny", reason: "Hook command effect changed during approval" };
    if (!matchesShellWorkingDirectoryIdentity(cwd, cwdIdentity)) return { decision: "deny", reason: "Hook working directory changed during approval" };
    if (card && approval) {
      const { refusal } = await saveStandingAnswerRule(card, approval, assertIntegrity);
      if (refusal !== undefined) return { decision: "deny", reason: refusal };
    }
    const policyEpoch = deps.permissionManager.getPolicyEpoch();
    const requireSavedHeadlessRule = current.reasonCode === HEADLESS_HOST_RULE_REASON_CODE;
    let spendHostPermit: (() => void) | undefined;
    if (plan.requiresExplicitUserApproval || requireSavedHeadlessRule) {
      spendHostPermit = () => {
        // Minting spends the signed approval, session grant, or exact saved rule proof.
        const permit = mintHostShellExecutionPermit({ plan, answer, requireSavedHeadlessRule, allowRuleDecision: current, floorSessionDecision: current, permissionManager: deps.permissionManager, binding });
        if (!consumeHostShellExecutionPermit({ ...binding, permit })) throw new Error("Hook host execution approval receipt is invalid");
      };
    }
    const checkCurrent = (): void => {
      const current = check();
      if (!controllerCurrent() || abortSignal?.aborted || current.decision === "deny" || requireSavedHeadlessRule && current.reasonCode !== HEADLESS_HOST_RULE_REASON_CODE ||
          (!requireSavedHeadlessRule && noApprover() && plan.mode === "plain") || effectIdentity(current) !== requestedEffect || deps.permissionManager.getPolicyEpoch() !== policyEpoch || !matchesShellWorkingDirectoryIdentity(cwd, cwdIdentity)) {
        throw new Error(`Hook command permission changed: ${current.reason}`);
      }
    };
    const assertAllowed = (): void => {
      platformHost.withLocality(checkCurrent);
    };
    const refreshAllowed = async (): Promise<void> => {
      if (!await refreshRemoteControllerBoundToSession(remoteControllerAuthority, payload.sessionId)) throw new Error("remote-controller-revoked");
      assertAllowed();
    };
    if (attachWorkingDirectory) {
      if (abortSignal?.aborted) return { decision: "deny", reason: "Hook command was cancelled" };
      attachWorkingDirectory(cwdIdentity.realpath, () => directory.dispose());
      transferred = true;
    }
    return { decision: "allow", reason: asksPerson ? "user approved hook command" : result.reason, plan, assertAllowed, refreshAllowed,
      ...(spendHostPermit ? { spendHostPermit } : {}) };
    } finally {
      if (!transferred) directory.dispose();
    }
  };
}
