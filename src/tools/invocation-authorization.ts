import { floorFromFileReads, typedAddressesHoldIn } from "../shared/turn-content.js";
import { startedOnCommandLine } from "../shared/turn-start.js";
import type { ApprovalPort } from "../permissions/approval-gate.js";
import { HEADLESS_HOST_RULE_REASON_CODE, HEADLESS_HOST_RULE_REQUIRED_CODE, isDirectRuleAsk, isNoApproverDenial, isProjectFileEdit, otherPrincipalFloor, permissionFloorCode, RULE_ASK_NO_APPROVER_CODE } from "../permissions/decision-pipeline.js";
import type { CommandRoute } from "../shared/agent-observation.js";
import { assertIssuedConversationShellRoute } from "../permissions/host-shell-execution-plan-issuance.js";
import { bindPendingAnswerRequest, openPendingAnswerCard, personAnswerStands, saveStandingAnswerRule, standingAnswerFor, toolUseAction, type StandingAnswer, type StandingAnswerUse } from "../permissions/pending-answer-policy.js";
import { RationaleHumanApprovalDeniedError } from "./pipeline/rationale-control.js";
import { agentBrowserScopeOf, browserApprovalCardFacts, browserExactOriginAdmissionDenial, userOwnedBrowserScopeOf } from "./browser-tools.js";
import { mcpIsolationCardFact } from "./pipeline/mcp-isolation-card-fact.js";
import { userOwnedSurfaceCardFacts, resolveUserOwnedSurfaceApproval } from "./pipeline/user-owned-surface.js";
import { isConfinedHostShellExecution, isWindowsContainerShell } from "../permissions/host-shell-execution-plan.js";
import { randomUUID } from "node:crypto";
import type { Tool } from "./base.js";
import type { RuntimePlugin } from "../plugins/types.js";
import type { ToolCategory, ToolExecutionContext, ToolSource, TrustLevel } from "./types.js";
import { caseFoldForMatch, foldCanonicalPathSeparators } from "../permissions/sensitive-paths.js";
import { registeredUnattendedStageOf, unattendedStageOf } from "../permissions/unattended-lane-registry.js";
import {
  isIssuedShellAllowRuleDecision,
  type PermissionCheckContext,
  type InitialPermission,
  type PermissionCheckResult,
} from "../permissions/permission-manager.js";
import { admitApprovalAnswer, answeredApprovalProvenance, approvalReasonFields, approvalRequestTarget, approvalTargetAbsence, HOST_PROVENANCE, pageOnlyRefusalText, isHostApprovalCancelledDecision, isHostApprovalRejectedDecision, RULE_PROVENANCE, type ApprovalDecision, type LinkedApprovalTarget } from "../permissions/approval-gate.js";
import type { PermissionEvaluationContext } from "../permissions/evaluation-context.js";
import type {
  HostShellExecutionPlan,
  HostShellExecutionPlanAuditProjection,
} from "../permissions/host-shell-execution-plan.js";
import type { DisposablePathPolicyRelaxation } from "../permissions/execution-router.js";
import type { HostShellExecutionPermitBinding } from "../permissions/host-shell-execution-permit.js";
import { recordHostShellPolicyAuthorization, resolveHostShellWorkingDirectory } from "../permissions/host-shell-execution-permit.js";
import {
  disposableContainerCapability,
  resolveReviewerSandboxCapability,
} from "../permissions/sandbox-capability.js";
import { resolveOwnerPluginSandboxRoot } from "../plugins/plugin-storage-layout.js";
import { isCanonicalBashTool, isCanonicalPowerShellTool } from "./shell-tools.js";
import { preparedShellFacts, type PreparedShellInvocation } from "./prepared-shell-invocation.js";
import { isCanonicalTerminalRunTool, terminalCommandScopeOf, type HostTerminalCommandScope } from "./terminal-run.js";
import { scopedRuleSubjectFor } from "./pipeline/scoped-rule-subject.js";
import { approvalCacheKeyIdentity, canonicalStringify, captureApprovalWorkingDirectory, getUserApprovalGeneration, lookupUserDecision, recordApproval } from "../permissions/user-approval-store.js";
import { ownerAway, sessionAuthorityWithheld, turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { approvalCardRuleVerdict, classifyApprovalRuleVerdict } from "./pipeline/approval-memory-skip.js";
import { createPluginReadjudicationBasis } from "../permissions/plugin-readjudication-evidence.js";
import { hostTerminalApprovalFacts } from "./pipeline/host-terminal-approval.js";
import {
  isRemoteControllerBoundToSession,
  remoteControllerOriginOf,
} from "../shared/chat-origin.js";
import type { ApprovalPurposeSuggestion } from "../shared/permission-review-status.js";
import { t } from "../i18n/index.js";
import { isExtensionSwitchedOffAbort } from "../shared/extension-switched-off-abort.js";
import { unansweredNotice, unansweredRefusal } from "./headless-denial-notice.js";
import { isOwnAddressInSchedule, runsSchedule, SAVE_SCHEDULE_HINT } from "./host-refusal.js";
import { fileTargetSealFailureKey } from "../permissions/target-seal.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { abortSupersedesApprovalDecision, answeredPermission, approvalFailureOutcome, hostShutdownDenial, isSettledRefusal, refusal } from "./pipeline/approval-outcome.js";
import { deniedCallKey, deniedEarlierInTurn, noteDeniedInTurn, noteUnansweredInTurn } from "./pipeline/turn-denials.js";
import { toolInvocationShutdownStarted } from "./invocation-ledger.js";
import { createLogger } from "../lib/logger.js";
import {
  hookChainFromDispatch } from "./pipeline/audit-entries.js";
import {
  emitPermissionReview, emitToolStart } from "./pipeline/display-mask.js";
import { maybeMaterializeRationaleControl } from "./pipeline/rationale-orchestrator.js";
import {
  authorizeRationaleResume,
  prepareRationaleResume,
} from "./pipeline/rationale-resume-runner.js";
import {
  dispatchReviewerForHeadless as dispatchReviewerForHeadlessImpl,
  dispatchReviewerForInteractiveAuto as dispatchReviewerForInteractiveAutoImpl,
  dispatchReviewerForRationale,
  reviewerInvocationId,
} from "./pipeline/reviewer-dispatch.js";
import { returnUserAbort, type UserAbortDeps,
} from "./pipeline/invocation-context.js";
import {
  runScriptHook,
  scriptHookRefusal,
  type InvocationRunnerServices,
} from "./invocation-services.js";
import type { AuditWriter } from "./pipeline/audit-writer.js";
import type {
  ToolCallMeta,
  ToolExecutorCallbacks,
  ToolPermissionContext,
  ToolResult,
  ToolUseBlock,
} from "./executor-contract.js";
import type {
  RationaleBatchExecutionContext,
  RationaleRequiredExecuteOneOutcome,
  RationaleResumeExecutionContext,
} from "./invocation-runner.js";
import { isOwnExtensionPageTool, type ResolvedPluginOperation } from "./plugin-operation-governance.js";
import type { PluginOperationPrincipal } from "../permissions/plugin-operation-grant.js";
import { errorMessage } from "../shared/error-message.js";
import { exactRulePassesUnsandboxedShellAsk, isGitBashHostPlan } from "../shared/unsandboxed-shell-ask.js";
import { EXACT_HOST_RULE_REASON_CODE, GIT_BASH_HOST_RULE_REASON_CODE, NO_APPROVER_MESSAGE, offersFloorSessionAllow, type PermissionDecisionRequest } from "../permissions/decision-pipeline.js";
import { completeVerifiedShellRepositoryProbe } from "../permissions/verified-shell-command.js";
import { screenEgressRequest } from "../permissions/reviewer/risk-classifier.js";
import { isCanonicalWebFetchTool } from "./web-fetch.js";
import { isTypedOwnAddressUrl } from "../permissions/egress-runtime.js";

const log = createLogger("executor");

type AuditToolCall = (...args: Parameters<AuditWriter["auditToolCall"]>) => Promise<void>;
type AuditPermissionAsk = (
  ...args: Parameters<AuditWriter["auditPermissionAsk"]>
) => Promise<void>;

export interface AuthorizationStageContext {
  services: InvocationRunnerServices;
  tool: Tool;
  pluginRuntimeInstance?: RuntimePlugin;
  toolUse: ToolUseBlock;
  source: ToolSource;
  trust: TrustLevel;
  invocationCategory: ToolCategory;
  approvalReasonPrefix: string | undefined;
  overlayTriggerOrigin: string | null | undefined;
  hostShellRequiresExplicitApproval: boolean;
  hostShellExecutionPlan: HostShellExecutionPlan | undefined;
  /** Starts work that only the approved run uses. */
  onCardOpens?: (() => void) | undefined;
  verifiedShellCommand?: import("../permissions/verified-shell-command.js").VerifiedShellCommand;
  preparedShellInvocation?: PreparedShellInvocation;
  commandRoute: CommandRoute | undefined;
  hostShellExecutionPlanAudit:
    | HostShellExecutionPlanAuditProjection | undefined;
  // Relaxations of the selected execution-route plan (execution-router).
  hostShellPathPolicyRelaxations: readonly DisposablePathPolicyRelaxation[] | undefined;
  hostShellExecutionPermitBinding: HostShellExecutionPermitBinding | undefined;
  /** The kinds of use this call's cards declare for a standing answer. */
  answerUses: readonly StandingAnswerUse[];
  processCwd?: import("../permissions/approval-gate.js").ApprovalRequestInput["processCwd"];
  hostShellAnswer: StandingAnswer | undefined;
  finalInput: Record<string, unknown>;
  invocationAllowedScope: { directories: string[] };
  sensitivePathPattern: string | null;
  invocationPermissionContext: ToolPermissionContext;
  evaluationContext: PermissionEvaluationContext;
  callbacks: ToolExecutorCallbacks | undefined;
  meta: ToolCallMeta;
  approvalPurpose: ApprovalPurposeSuggestion | undefined;
  auditInput: Record<string, unknown>;
  abortSignal: AbortSignal | undefined;
  rationaleResumeContext: RationaleResumeExecutionContext | undefined;
  rationaleBatchContext: RationaleBatchExecutionContext | undefined;
  targetFilePath: string | undefined;
  linkedTargets: readonly LinkedApprovalTarget[];
  canonicalTargets: Array<{ filePath: string; canonicalPath: string }>;
  assertFileTargetsUnchanged?: () => void;
  approvalCacheKey: string | undefined;
  executionCwd: string;
  auditCurrentToolCall: AuditToolCall;
  /** Writes the attempt's row as a cancellation: a stop no permission decided. */
  auditCancelledToolCall: AuditToolCall;
  /** True once this attempt claimed its terminal row. */
  terminalClaimed?: () => boolean;
  /** A browser_execute inner call's refusal, heard by its run as the host fixes it. */
  onBrowserActionRefused?: () => void;
  auditCurrentPermissionAsk: AuditPermissionAsk;
  withHostShellExecutionPlan: (result: ToolResult) => ToolResult;
  abortDeps: (input: Record<string, unknown>) => UserAbortDeps;
  returnRationaleResumeBlock: (
    reason: string,
    input: Record<string, unknown>,
    blockedPermission?: PermissionCheckResult,
    hookChain?: import("./pipeline/permission-decision.js").HookResult[],
  ) => Promise<ToolResult>;
  sessionId: string | undefined;
  startTime: number;
  fileWritePolicy?: PermissionCheckContext["fileWritePolicy"];
  floor?: PermissionDecisionRequest["floor"];
  // Rule "Tainted project read": the manager may lift this read's other-principal floor.
  taintedProjectRead?: true;
  /** What tools returned is all that stands against the call; see `isOnlyReadContent`. */
  onlyReadContent?: true;
  /** The runner sealed this folder search so that each file it opens is checked. */
  checksSearchedFiles?: true;
  admissionDenial?: PermissionDecisionRequest["admissionDenial"];
  paths?: PermissionDecisionRequest["paths"];
  secretRead?: boolean;
  shellReadOnlyProven?: boolean;
  shellEscalated?: boolean;
  directoryAuthorization?: { permission: PermissionCheckResult; humanApproved: StandingAnswer | undefined; pendingRationale?: true; requestHumanApproval?: (input: { requestId: string; abortSignal?: AbortSignal }) => Promise<import("../permissions/approval-gate.js").ApprovalDecision> };
  permissionResult: PermissionCheckResult | undefined;
  hostTerminalReapproval?: boolean;
  reviewedPermissionForCard?: PermissionCheckResult;
  cardRequestId?: string;
  onApprovalDecision?: (decision: import("../permissions/approval-gate.js").ApprovalDecision) => void;
  resolvedPluginOperation: ResolvedPluginOperation | undefined;
  pluginOperationPrincipal: PluginOperationPrincipal | undefined;
}

export interface AuthorizedInvocation {
  outcome: "authorized";
  /** The person's standing answer this action rests on; undefined when the policy decided it. */
  humanApproved: StandingAnswer | undefined;
  /** The person left the files switch on the card of a proposed schedule on. */
  scheduleFilesOn: boolean;
  approvedPolicyEpoch?: string;
  permissionRecheckResult?: PermissionCheckResult;
  checkCurrentPermission?: () => PermissionCheckResult;
  authorizeGrepCandidate?: ToolExecutionContext["authorizeGrepCandidate"];
  hostTerminalRuleVersions?: () => readonly import("../core-protocol/messages.js").TerminalRuleVersion[] | undefined;
  checkCurrentHostTerminalPermission?: () => PermissionCheckResult;
  permissionResult: PermissionCheckResult | undefined;
  /** The standing answer to the card that carried the explicit host shell binding. */
  hostShellAnswer: StandingAnswer | undefined;
  /** Host-issued allow-rule decision that authorized an explicit host shell. */
  hostShellAllowRuleDecision: PermissionCheckResult | undefined;
}

export async function authorizeToolInvocation(
  context: AuthorizationStageContext,
): Promise<
  AuthorizedInvocation | ToolResult | RationaleRequiredExecuteOneOutcome
> {
  const {
    services,
    tool,
    toolUse,
    source,
    trust,
    invocationCategory,
    approvalReasonPrefix,
    overlayTriggerOrigin,
    hostShellRequiresExplicitApproval,
    hostShellExecutionPlan,
    onCardOpens,
    verifiedShellCommand,
    preparedShellInvocation,
    hostShellExecutionPlanAudit,
    commandRoute,
    hostShellPathPolicyRelaxations,
    hostShellExecutionPermitBinding,
    answerUses,
    processCwd,
    finalInput,
    invocationAllowedScope,
    sensitivePathPattern,
    invocationPermissionContext,
    evaluationContext,
    callbacks,
    meta,
    approvalPurpose,
    auditInput,
    abortSignal,
    rationaleResumeContext,
    rationaleBatchContext,
    targetFilePath,
    linkedTargets,
    canonicalTargets,
    approvalCacheKey,
    executionCwd,
    auditCurrentToolCall,
    auditCurrentPermissionAsk,
    withHostShellExecutionPlan,
    abortDeps,
    returnRationaleResumeBlock,
    sessionId,
    startTime,
  } = context;
  let loadedRulesCwd: string | undefined;
  async function finishAuthorizationRefusal(
    message: string,
    permission: PermissionCheckResult,
    { endMeta = meta, hookChain, durationMs = Date.now() - startTime }: {
      endMeta?: typeof meta;
      hookChain?: ReturnType<typeof hookChainFromDispatch>;
      durationMs?: number;
    } = {},
  ): Promise<ToolResult> {
    emitToolStart(callbacks, toolUse.name, finalInput, meta);
    const explicitAsk = endMeta.hostDenial === "no-approver" && permission.reasonCode === RULE_ASK_NO_APPROVER_CODE;
    const unanswered = endMeta.hostDenial === "no-approver" && !explicitAsk;
    const savingHelps = unanswered && (isCanonicalWebFetchTool(tool) ? isOwnAddressInSchedule(finalInput.url) : permission.pipelineRequest?.shell?.getsOwnAddress === "other" && runsSchedule());
    const notice = explicitAsk ? t("be_executor.headlessExplicitAsk")
      : savingHelps ? t("be_executor.saveScheduleForOwnAddress")
      : unanswered ? unansweredNotice(toolUse.name, source, permission, hostShellExecutionPlanAudit) : message;
    if (endMeta.hostDenial === "no-approver") message = `${unansweredRefusal(message, permission)}${savingHelps ? ` ${SAVE_SCHEDULE_HINT}` : ""}`;
    const completionMeta: typeof meta = explicitAsk ? { ...endMeta, hostDenialReason: RULE_ASK_NO_APPROVER_CODE }
      : unanswered ? { ...endMeta, hostDenialReason: "no-approver" }
        : permission.reasonCode === "policy-unreadable" ? { ...endMeta, refusalNotice: services.permissionManager?.unreadableRulesNotice(loadedRulesCwd) ?? permission.reason } : endMeta;
    callbacks?.onToolEnd?.(toolUse.name, notice, true, completionMeta, undefined, durationMs);
    await auditCurrentToolCall(
      sessionId, toolUse.name, source, trust, finalInput, message, true, startTime,
      permission, Infinity, invocationPermissionContext, invocationCategory, executionCwd,
      undefined, undefined, hookChain,
    );
    return withHostShellExecutionPlan({
      tool_use_id: toolUse.id,
      content: message,
      is_error: true,
      hostRefused: true,
      refusedBeforeRun: true,
      ...(endMeta.hostDenial === undefined ? {} : { unansweredRefusals: noteUnansweredInTurn(source, toolUse, executionCwd) }),
      durationMs,
    });
  }

  let { permissionResult, hostShellAnswer } = context;
  const cardAction = toolUseAction(toolUse.id);
  // The directory lane has already consumed this exact invocation's central
  // policy and, when required, its human card. Carry that authority once.
  let humanApproved = standingAnswerFor(context.directoryAuthorization?.humanApproved, cardAction);
  if (context.directoryAuthorization?.humanApproved !== undefined && humanApproved === undefined) {
    throw new Error("Directory authorization carries no standing answer for this action");
  }
  let personAsked = false;
  let scheduleFilesOn = false;
  let approvedPolicyEpoch = humanApproved ? services.permissionManager?.getPolicyEpoch() : undefined;
  let permissionRecheckResult: PermissionCheckResult | undefined;
  if (context.directoryAuthorization !== undefined) {
    if (rationaleResumeContext !== undefined && !context.directoryAuthorization.pendingRationale) {
      return returnRationaleResumeBlock("Directory authorization cannot resume a sealed rationale action", finalInput, context.directoryAuthorization.permission);
    }
    if (context.directoryAuthorization.permission.decision !== "allow" && !context.directoryAuthorization.pendingRationale) {
      throw new Error("Directory authorization requires an allow decision");
    }
    permissionResult = context.directoryAuthorization.permission;
  }
  // The PermissionManager's own layer-3 allow-rule decision that authorized an
  // explicit host request, carried by identity to the permit mint.
  let hostShellAllowRuleDecision: PermissionCheckResult | undefined;

  // Normalize host facts before the shared policy decision.
  const metaOverride = source === "builtin" && tool.category === "meta"
    ? tool.decisionOverride
    : undefined;
  const remoteControllerOrigin = remoteControllerOriginOf(
    invocationPermissionContext.remoteControllerAuthority,
  );
  const hostTerminalScope: HostTerminalCommandScope | undefined = isCanonicalTerminalRunTool(tool)
    ? terminalCommandScopeOf(invocationPermissionContext.approvalMemory)
    : undefined;
  const otherPrincipal = invocationPermissionContext.otherPrincipal === true || approvalReasonPrefix !== undefined;
  const floor = context.floor ?? (otherPrincipal
    ? otherPrincipalFloor("another principal's request requires local allow-once approval", approvalReasonPrefix === undefined ? floorFromFileReads(invocationPermissionContext.content) : undefined)
    : undefined);
  // An address of this computer that the user wrote is opened without a question, whatever the turn read since.
  const typedOwnAddress = (): boolean => isCanonicalWebFetchTool(tool) && typeof finalInput.url === "string"
    && isTypedOwnAddressUrl(sessionId, URL.parse(finalInput.url));
  const typedAddressesHold = typedAddressesHoldIn(invocationPermissionContext);
  let hostTerminalRuleVersions: AuthorizedInvocation["hostTerminalRuleVersions"];
  let checkCurrentHostTerminalPermission: AuthorizedInvocation["checkCurrentHostTerminalPermission"];
  let initialPermission: (() => InitialPermission) | undefined;
  let originalPermission: PermissionCheckResult | undefined;
  let checkCurrentPermission: (() => PermissionCheckResult) | undefined;
  let authorizeGrepCandidate: AuthorizedInvocation["authorizeGrepCandidate"];
  const needsCentralDecision = context.directoryAuthorization === undefined || context.directoryAuthorization.pendingRationale === true;
  if (needsCentralDecision || hostTerminalScope) {
    const shellDialect = isCanonicalBashTool(tool)
      ? "bash" as const
      : isCanonicalPowerShellTool(tool) ? "powershell" as const : undefined;
    // Select the dialect from the terminal's sealed shell, never the model's arguments.
    const shellRuleSubject = shellDialect !== undefined && typeof finalInput.command === "string"
      ? {
          kind: "shell" as const,
          dialect: shellDialect,
          command: finalInput.command,
          cwd: resolveHostShellWorkingDirectory(
            executionCwd,
            typeof finalInput.cwd === "string" && finalInput.cwd.length > 0 ? finalInput.cwd : undefined,
          ),
        }
      : hostTerminalScope !== undefined && typeof finalInput.command === "string"
        ? { kind: "shell" as const, dialect: hostTerminalScope.shell === "pwsh" ? "powershell" as const : "bash" as const, command: finalInput.command, cwd: hostTerminalScope.physicalCwd,
            hostTerminal: { shell: hostTerminalScope.shell, cwd: hostTerminalScope.physicalCwd } }
        : undefined;
    const shellExecution = shellDialect !== undefined && hostShellExecutionPlan !== undefined
      ? {
          runsSandboxed: isConfinedHostShellExecution(hostShellExecutionPlan, invocationPermissionContext.disposableSubstrate)
            || invocationPermissionContext.disposableSubstrate !== undefined,
          pathPolicyRelaxations: hostShellPathPolicyRelaxations ?? [],
          ...(shellDialect === "bash" && preparedShellInvocation !== undefined && !isWindowsContainerShell(hostShellExecutionPlan)
            && invocationPermissionContext.disposableSubstrate === undefined
             ? { environmentSnapshot: preparedShellFacts(preparedShellInvocation).environment } : {}),
           ...(isGitBashHostPlan(hostShellExecutionPlan) && hostShellExecutionPermitBinding !== undefined
             ? { allowedDirectories: hostShellExecutionPermitBinding.allowedDirectories } : {}),
        } : hostTerminalScope !== undefined
          // The user's host terminal decides on its sealed host route's relaxations.
          ? { runsSandboxed: false, pathPolicyRelaxations: hostShellPathPolicyRelaxations ?? [] }
          : undefined;
    const scopedSubjectCandidate = scopedRuleSubjectFor(tool, finalInput, executionCwd, canonicalTargets);
    // Guest file paths belong to the workload namespace, never to host Edit scopes.
    const scopedRuleSubject = scopedSubjectCandidate?.kind === "edit"
      && invocationPermissionContext.disposableSubstrate?.authority === "workload-broker"
      ? undefined : scopedSubjectCandidate;
    const projectRulesCwd = hostShellExecutionPermitBinding?.cwdIdentity?.realpath ?? shellRuleSubject?.cwd ?? executionCwd;
    if (services.permissionManager && projectRulesCwd !== undefined) {
      loadedRulesCwd = projectRulesCwd;
      if (hostTerminalScope || (!invocationPermissionContext.disposableShellRoute && hostShellExecutionPlan?.mode === "plain")) {
        await services.permissionManager.ensurePermissionRulesLoaded(projectRulesCwd);
      } else await services.permissionManager.ensureProjectRulesLoaded(projectRulesCwd);
    }
    const fileWritePolicy = context.fileWritePolicy;
    let projectApprovalGeneration: string | undefined;
    let projectApprovalDenial: PermissionDecisionRequest["admissionDenial"];
    const approvalMemory = invocationPermissionContext.approvalMemory;
    const approvalScope = approvalMemory?.kind === "key" ? approvalMemory.scope : undefined;
    const turnPolicy = turnExtensionPolicyContext.getStore();
    if (fileWritePolicy?.insideProject && scopedRuleSubject?.kind === "edit" && isProjectFileEdit(tool) &&
        (invocationPermissionContext.headless || ownerAway(invocationPermissionContext.start) || registeredUnattendedStageOf(sessionId)) &&
        (approvalScope?.kind === "path" || approvalScope?.kind === "paths" && tool.name === "apply_patch")) {
      try {
        const generation = getUserApprovalGeneration();
        const routineProjectLookup = invocationPermissionContext.headless === true && sessionId !== undefined &&
          (turnPolicy?.routineProjectApprovalSessionId === sessionId ||
            turnPolicy?.withholdSessionAuthority === true && turnPolicy.autonomousHostCommands === true);
        const stored = await lookupUserDecision(tool.name, canonicalStringify(finalInput), source, invocationPermissionContext.trustOrigin,
          approvalCacheKeyIdentity(approvalCacheKey, approvalMemory), executionCwd, sessionId, routineProjectLookup ? "routine-project" : true);
        if (stored?.decision === "deny") projectApprovalDenial = { code: "rule-deny", reason: "Tool decision for this target denied in permission settings." };
        else if (stored?.scope === "persistent") {
          if (approvalScope.kind === "path") projectApprovalGeneration = generation;
          else {
            const targets = new Set(scopedRuleSubject.targets?.map(target => target.filePath));
            if (targets.size > 0 && targets.size === approvalScope.paths.length && approvalScope.paths.every(path => targets.has(path))) {
              projectApprovalGeneration = generation;
            }
          }
        }
      } catch {
        projectApprovalDenial = { code: "policy-unreadable", reason: "The stored permission decisions could not be read." };
      }
    }
    const permissionContext = (requireHuman?: true, candidatePaths?: PermissionDecisionRequest["paths"]): PermissionCheckContext => ({
      ...invocationPermissionContext,
      ...(requireHuman ? { manualRerun: true as const } : {}),
      decisionOverride: metaOverride,
      fileWritePolicy: fileWritePolicy && projectApprovalGeneration !== undefined ? { ...fileWritePolicy, projectApprovalGeneration } : fileWritePolicy,
      ...(typedAddressesHold ? { isOwnAddress: (url: string) => isTypedOwnAddressUrl(sessionId, URL.parse(url)) } : {}),
      ...(typedAddressesHold && typedOwnAddress() ? { ownAddress: true as const, floor: floor?.code === "other-principal" ? undefined : floor } : { floor }),
      ...(context.taintedProjectRead ? { taintedProjectRead: true as const } : {}),
      admissionDenial: context.admissionDenial
        ?? browserExactOriginAdmissionDenial(
          tool,
          finalInput,
          invocationPermissionContext.approvalMemory,
          sessionId,
          services.permissionManager?.browserSites,
        )
        ?? projectApprovalDenial,
      ...(hostTerminalScope ? { hostTerminalTurn: hostTerminalScope } : {}),
      userOwnedBrowser: userOwnedBrowserScopeOf(tool, invocationPermissionContext.approvalMemory),
      agentBrowser: agentBrowserScopeOf(tool, invocationPermissionContext.approvalMemory),
      trustOrigin: invocationPermissionContext.trustOrigin,
      paths: candidatePaths ?? context.paths,
      ...(candidatePaths === undefined ? {} : { reportUnattendedDenials: false as const }),
      secretRead: context.secretRead,
      shellReadOnlyProven: context.shellReadOnlyProven,
      shellEscalated: context.shellEscalated,
      mcpReadOnlyHint: tool.mcpReadOnlyHint === true && (source !== "plugin" || invocationCategory === "read"),
      ...(isOwnExtensionPageTool(tool, invocationPermissionContext.extensionPage) ? { ownExtensionPage: true as const } : {}),
      unattendedInvokedEffect: tool.unattendedEffect ?? "unknown",
      unattendedCallInput: auditInput,
      invocationSubject: finalInput, invocationCwd: executionCwd,
      ...(shellRuleSubject ? { ruleSubject: shellRuleSubject } : {}),
      ...(verifiedShellCommand ? { verifiedShellCommand } : {}),
      ...(hostShellExecutionPlan === undefined ? {} : { hostShellExecutionPlan }),
      ...(hostShellExecutionPermitBinding ? { hostShellCwdIdentity: hostShellExecutionPermitBinding.cwdIdentity ?? null } : {}),
      ...(shellExecution === undefined ? {} : { shellExecution }),
      ...(shellDialect !== undefined && hostShellExecutionPlan !== undefined && invocationPermissionContext.disposableSubstrate === undefined
        ? { nativeToolLaunch: true as const } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(scopedRuleSubject ? { ruleSubject: scopedRuleSubject } : {}),
      ...(projectRulesCwd !== undefined ? { projectRulesCwd } : {}),
      approvedRoots: [executionCwd],
    });
    const readPermission = (requireHuman?: true): PermissionCheckResult => services.permissionManager
      ? services.permissionManager.checkDetailed(toolUse.name, source, invocationCategory, overlayTriggerOrigin, permissionContext(requireHuman), { recheck: originalPermission })
      : {
          decision: "deny", provenance: HOST_PROVENANCE,
          reason: "Permission manager is unavailable",
          forceModal: true,
        };
    const checkPermission = (): PermissionCheckResult => checkWithCurrentFileTargets(() => {
      const current = readPermission();
      return context.hostTerminalReapproval && current.decision === "allow" ? readPermission(true) : current;
    });
    checkCurrentPermission = checkPermission;
    const manager = services.permissionManager;
    if (manager) initialPermission = () => checkWithCurrentFileTargets(() =>
      manager.checkDetailed(toolUse.name, source, invocationCategory, overlayTriggerOrigin, permissionContext(), { signal: abortSignal }));
    const stage = registeredUnattendedStageOf(sessionId);
    // A folder search with nobody here checks each file it opens, so a protected file below the folder stays closed as when it is named.
    if (context.checksSearchedFiles && manager) {
      authorizeGrepCandidate = async (lexical, runtimePath, signal) => {
        if (signal?.aborted || unattendedStageOf(sessionId) !== stage) return false;
        const initial = manager.checkDetailed(toolUse.name, source, invocationCategory, overlayTriggerOrigin, permissionContext(undefined, [{
          lexical, runtimePath, canonical: caseFoldForMatch(foldCanonicalPathSeparators(runtimePath)), effect: "read",
        }]), { signal: signal ?? abortSignal });
        const result = "pending" in initial ? await initial.pending : initial;
        return !signal?.aborted && !abortSignal?.aborted && unattendedStageOf(sessionId) === stage && result.decision === "allow";
      };
    }
    if (hostTerminalScope && services.permissionManager) {
      const manager = services.permissionManager;
      hostTerminalRuleVersions = () => manager.loadedPermissionRuleVersions(projectRulesCwd);
      checkCurrentHostTerminalPermission = () => {
        if (!manager.areLoadedPermissionRulesCurrent(projectRulesCwd)) {
          return refusal("Permission rules changed before typing.", RULE_PROVENANCE);
        }
        return checkPermission();
      };
    }
  }
  function checkWithCurrentFileTargets<T extends InitialPermission>(evaluate: () => T): T | PermissionCheckResult {
    const { assertFileTargetsUnchanged } = context;
    if (!assertFileTargetsUnchanged) return evaluate();
    let targetsChecked = false;
    try {
      return withLocalityDecision(() => {
        assertFileTargetsUnchanged();
        targetsChecked = true;
        return evaluate();
      });
    } catch (error) {
      if (targetsChecked) throw error;
      return refusal(t(fileTargetSealFailureKey(error)), RULE_PROVENANCE);
    }
  }
  if (needsCentralDecision && checkCurrentPermission) {
    const { reviewedPermissionForCard, directoryAuthorization } = context;
    const manager = services.permissionManager;
    const first = reviewedPermissionForCard !== undefined && manager !== undefined
      ? checkWithCurrentFileTargets(() => manager.recheckPermission(reviewedPermissionForCard))
      : directoryAuthorization?.pendingRationale
      ? checkWithCurrentFileTargets(() => directoryAuthorization.permission)
      : initialPermission?.() ?? checkCurrentPermission();
    if ("pending" in first) {
      const resolved = await first.pending;
      abortSignal?.throwIfAborted();
      permissionResult = checkWithCurrentFileTargets(() => resolved);
    } else permissionResult = first;
    originalPermission = permissionResult;
    if (context.hostTerminalReapproval && permissionResult.decision === "allow") permissionResult = checkCurrentPermission();
    if (!permissionResult) {
      throw new Error("Permission evaluation returned no result");
    }
    if (permissionResult.decision === "allow" && permissionResult.pipelineRequest?.shell?.verifiedHostRead) {
      const probed = await completeVerifiedShellRepositoryProbe(verifiedShellCommand, () => {
        if (abortSignal?.aborted) return false;
        const current = checkCurrentPermission();
        return current.decision === "allow" && current.pipelineRequest?.shell?.verifiedHostRead === true;
      });
      if (probed !== undefined && initialPermission) {
        const fresh = initialPermission();
        originalPermission = "pending" in fresh ? await fresh.pending : fresh;
        abortSignal?.throwIfAborted();
        permissionResult = checkCurrentPermission();
      }
    }
    // Retain the host-issued rule receipt where one exists. Other central
    // allows receive an exact live-action policy permit below.
    if ((hostShellExecutionPlan?.executionRequest === "host" || permissionResult.reasonCode === EXACT_HOST_RULE_REASON_CODE ||
      permissionResult.reasonCode === GIT_BASH_HOST_RULE_REASON_CODE || permissionResult.reasonCode === HEADLESS_HOST_RULE_REASON_CODE) &&
        isIssuedShellAllowRuleDecision(permissionResult, services.permissionManager)) {
      hostShellAllowRuleDecision = permissionResult;
    }

    // #885 v6 (§5.3): the untrusted `tool.writesToOwnSandbox` self-claim is no
    // longer threaded to the reviewer — the auto-LOW keys solely on the
    // HOST-computed `ownerPluginSandboxRoot` + host-verified path containment.
    // A plugin whose data root is not the host's real directory gets no owner
    // sandbox, so no auto-LOW: the stricter path.
    const ownerPluginSandboxRoot = tool.pluginId ? resolveOwnerPluginSandboxRoot(tool.pluginId) : undefined;
    const sandboxAttestation = {
      ...(ownerPluginSandboxRoot !== undefined ? { ownerPluginSandboxRoot } : {}),
    };
    // The pipeline keeps the order: admission, deny and ask rules, floors and the unattended lane still decide before this.
    if (permissionResult.decision !== "allow" && permissionResult.pipelineRequest && !permissionResult.pipelineRequest.exfiltration
      && services.permissionManager && typedAddressesHold && typedOwnAddress()) {
      permissionResult = services.permissionManager.resolveRememberedPermission(permissionResult, "The user wrote this address of this computer in the conversation.");
    }
    // Stored grants are stage-three evidence even when the initial mode path
    // has no human approver. The manager preserves admission, floor and ask
    // precedence when it incorporates a matching grant.
    const ordinaryRequest = permissionResult.pipelineRequest;
    // An anchored batch still uses memory for attended asks that do not start automatic review.
    const canCheckBatchMemory = rationaleBatchContext === undefined ||
      (permissionResult.decision === "ask" && ordinaryRequest?.headless === false &&
        !(permissionResult.reviewer?.route === "foreground-auto" && permissionResult.reviewer.verdict === undefined));
    if (permissionResult.decision !== "allow" && ordinaryRequest !== undefined && !ordinaryRequest.unattended && !ordinaryRequest.admissionDenial &&
        !ordinaryRequest.floor && !ordinaryRequest.fileWrite?.headlessEdit && !(ordinaryRequest.headless && (ordinaryRequest.shell?.ordinaryHost || ordinaryRequest.shell?.headlessExecution)) && ordinaryRequest.rules?.deny === undefined && ordinaryRequest.rules?.ask === undefined && ordinaryRequest.ruleAnalysisAsk === undefined &&
        ordinaryRequest.manualRerun !== true && !context.hostTerminalReapproval && context.reviewedPermissionForCard === undefined && rationaleResumeContext === undefined &&
        canCheckBatchMemory && services.permissionManager !== undefined) {
      const memorySkip = await services.tryUserApprovalMemorySkip(
        toolUse.name,
        source,
        invocationCategory,
        tool.pathFields ?? [],
        finalInput,
        executionCwd,
        invocationAllowedScope.directories,
        sensitivePathPattern ? [sensitivePathPattern] : [],
        invocationPermissionContext,
        approvalCacheKey,
        sandboxAttestation,
        reviewerInvocationId(meta),
        tool.mcpServerId,
        tool.workerId,
        tool.pluginId,
        hostShellExecutionPlan,
        auditInput,
        sessionId,
      );
      if (memorySkip) {
        permissionResult = services.permissionManager.resolveRememberedPermission(permissionResult, memorySkip.reason);
      } else if (sessionId !== undefined && ordinaryRequest.headless === false && !ordinaryRequest.exfiltration && isCanonicalWebFetchTool(tool)
          && invocationPermissionContext.approvalMemory?.kind === "key" && invocationPermissionContext.approvalMemory.scope.kind === "origin"
          && typeof finalInput.url === "string" && screenEgressRequest({ url: finalInput.url, allowPrivateNetwork: false }).outcome !== "screened"
          && !sessionAuthorityWithheld(sessionId) && services.permissionManager.browserSites.allowsExactOrigin(sessionId, finalInput.url)) {
        // One site grant covers opening and fetching (owner decision 2026-12-11): the agent-browser card's "this site" answer for this
        // conversation answers web_fetch on that exact origin, at the same remembered-approval step and with the same screens the browser applies.
        permissionResult = services.permissionManager.resolveRememberedPermission(permissionResult, "agent browser site grant for this conversation");
      }
    }
    if (
      permissionResult.decision === "ask" && !context.hostTerminalReapproval && rationaleResumeContext === undefined && permissionResult.reviewer?.verdict === undefined &&
      (permissionResult.reviewer?.route === "foreground-auto" ||
        rationaleBatchContext !== undefined && permissionResult.reviewer?.route === "headless")
    ) {
      const dispatchInitialReview = rationaleBatchContext !== undefined
        ? dispatchReviewerForRationale
        : dispatchReviewerForInteractiveAutoImpl;
      const reviewerResult = await dispatchInitialReview(
        services.permissionManager,
        toolUse.name,
        source,
        invocationCategory,
        tool.pathFields ?? [],
        finalInput,
        invocationAllowedScope.directories,
        sensitivePathPattern ? [sensitivePathPattern] : [],
        invocationPermissionContext,
        evaluationContext,
        // Issue #664 P1 — manifest-declared sandbox-write self-attestation
        // populated from the Tool descriptor. `ownerPluginSandboxRoot` is
        // computed only when the tool is plugin-owned; builtin / MCP tools
        // have no sandbox root and the auto-LOW rule will not engage.
        sandboxAttestation,
        callbacks,
        meta,
        approvalPurpose,
        hostShellExecutionPlan,
        abortSignal,
        auditInput,
        sessionId,
        permissionResult,
      );
      if (abortSignal?.aborted) {
        return withHostShellExecutionPlan(
          await returnUserAbort(abortDeps(finalInput)),
        );
      }
      if (reviewerResult) {
        permissionResult = reviewerResult;
      }
    }
    const needsRationaleSecurityContext =
      rationaleBatchContext !== undefined ||
      rationaleResumeContext !== undefined;
    const sandboxCapability = needsRationaleSecurityContext
      ? resolveReviewerSandboxCapability(
          source,
          toolUse.name,
          tool.mcpServerId,
          tool.workerId,
          tool.pluginId,
          hostShellExecutionPlan,
          invocationPermissionContext.disposableSubstrate,
        )
      : undefined;
    const sandboxExecutionPlan: Record<string, unknown> | undefined =
      sandboxCapability === undefined
        ? undefined
        : {
            // v2 adds the exact sealed host-shell plan to the canonical action
            // identity. A stale v1 rationale ticket therefore fails closed on
            // resume instead of authorizing a changed execution substrate.
            version:
              hostShellExecutionPlanAudit === undefined
                ? "rationale-sandbox-execution-plan/v1"
                : "rationale-sandbox-execution-plan/v2",
            executionCwd,
            allowedDirectories: [...invocationAllowedScope.directories],
            checkpointAvailable: permissionResult.pipelineRequest?.fileWrite?.checkpointAvailable === true,
            capability: {
              kind: sandboxCapability.kind,
              confidence: sandboxCapability.confidence,
              platform: sandboxCapability.platform,
              reason: sandboxCapability.reason,
              ...(sandboxCapability.confines === undefined
                ? {}
                : {
                    confines: {
                      filesystem: sandboxCapability.confines.filesystem,
                      process: sandboxCapability.confines.process,
                      network: sandboxCapability.confines.network,
                    },
                  }),
            },
            ...(hostShellExecutionPlanAudit === undefined
              ? {}
              : { hostShellExecutionPlan: hostShellExecutionPlanAudit }),
          };
    if (rationaleBatchContext && sandboxCapability && sandboxExecutionPlan) {
      const reviewedPermissionForCard = permissionResult;
      const rationaleControl = await maybeMaterializeRationaleControl(
        rationaleBatchContext.runtime,
        {
          batchId: rationaleBatchContext.batchId,
          originalToolUseIds: rationaleBatchContext.originalToolUseIds,
          completedToolUseIds: rationaleBatchContext.completedToolUseIds,
          toolUseId: toolUse.id,
          originalInput: toolUse.input,
          finalInput,
          toolName: toolUse.name,
          toolVersion: tool.version,
          source,
          category: invocationCategory,
          ...(tool.pluginId === undefined ? {} : { pluginId: tool.pluginId }),
          ...(tool.mcpServerId === undefined
            ? {}
            : { mcpServerId: tool.mcpServerId }),
          ...(tool.workerId === undefined ? {} : { workerId: tool.workerId }),
          invocationTrustOrigin: invocationPermissionContext.trustOrigin,
          canonicalTargets: canonicalTargets.map(
            (target) => target.canonicalPath,
          ),
          ...(approvalCacheKey === undefined ? {} : { approvalCacheKey }),
          hasSettledHumanDenial: () => services.invocationTerminal.settledRationaleRefusal !== undefined,
          switchedOffResult: () => isExtensionSwitchedOffAbort(abortSignal?.reason) ? t("be_executor.extensionSwitchedOffBeforeRun") : undefined,
          recordTerminalDenial: async (reason, stopped) => {
            const settled = services.invocationTerminal.settledRationaleRefusal;
            if (context.terminalClaimed?.() || (settled === undefined && abortSignal?.aborted)) return;
            // A card stopped by the quit is the host's refusal; any other stop is the user's, as on the ordinary path.
            // Either stop is a cancellation; a card that ends without a stop is refused, a denial.
            const quit = settled === undefined && stopped === true && toolInvocationShutdownStarted();
            await (stopped === true ? context.auditCancelledToolCall : auditCurrentToolCall)(sessionId, toolUse.name, source, trust, finalInput, reason, true,
              startTime, settled ?? (quit ? hostShutdownDenial() : refusal(reason, RULE_PROVENANCE)), Infinity,
              invocationPermissionContext, invocationCategory, executionCwd, undefined,
              stopped === true && settled === undefined ? quit ? "host-shutdown" : "user-abort" : undefined);
          },
          requestHumanApproval: context.directoryAuthorization?.requestHumanApproval ?? (async ({ requestId, abortSignal: cardAbortSignal }) => {
            let approvalDecision: import("../permissions/approval-gate.js").ApprovalDecision | undefined;
            const cardAuthorization = await authorizeToolInvocation({ ...context, directoryAuthorization: undefined,
              rationaleBatchContext: undefined, rationaleResumeContext: undefined,
              reviewedPermissionForCard, cardRequestId: requestId,
              abortSignal: services.invocationTerminal.bindAbortSignal(cardAbortSignal),
              onApprovalDecision: (decision) => { approvalDecision = decision; },
            });
            if (approvalDecision === undefined && "tool_use_id" in cardAuthorization && cardAuthorization.is_error === true) {
              throw new RationaleHumanApprovalDeniedError(cardAuthorization.content);
            }
            if (approvalDecision === undefined) throw new Error("Approval did not produce an authenticated decision");
            return approvalDecision;
          }),
          sandboxCapability,
          sandboxExecutionPlan,
          permission: permissionResult,
          eligibilityContext: {
            headless: invocationPermissionContext.headless === true,
            forceModal: permissionResult.forceModal === true,
            approvalReasonPrefix: approvalReasonPrefix ?? null,
          },
        },
      );
      if (rationaleControl) {
        return { outcome: "rationale-required", control: rationaleControl };
      }
    }
    // A high that cannot offer a model choice is finalized at the ordinary card boundary.
    if (rationaleResumeContext === undefined && sessionId !== undefined && permissionResult.reviewer?.verdict?.level === "high" &&
        permissionResult.reviewer.requestId !== undefined) {
      services.permissionManager?.resolveReviewerChoice(sessionId, permissionResult.reviewer.requestId, "deny");
    }
    if (rationaleResumeContext) {
      if (isDirectRuleAsk(permissionResult.reasonCode)) {
        return returnRationaleResumeBlock("This invocation requires a direct human answer", finalInput, permissionResult);
      }
      if (!sandboxCapability || !sandboxExecutionPlan) {
        return returnRationaleResumeBlock(
          "current sandbox capability could not be resolved",
          finalInput,
          permissionResult,
        );
      }
      const prepared = await prepareRationaleResume(
        rationaleResumeContext.request,
        {
          finalInput,
          toolName: toolUse.name,
          toolVersion: tool.version,
          source,
          category: invocationCategory,
          ...(tool.pluginId === undefined ? {} : { pluginId: tool.pluginId }),
          ...(tool.mcpServerId === undefined
            ? {}
            : { mcpServerId: tool.mcpServerId }),
          ...(tool.workerId === undefined ? {} : { workerId: tool.workerId }),
          invocationTrustOrigin: invocationPermissionContext.trustOrigin,
          canonicalTargets: canonicalTargets.map(
            (target) => target.canonicalPath,
          ),
          ...(approvalCacheKey === undefined ? {} : { approvalCacheKey }),
          sandboxCapability,
          sandboxExecutionPlan,
          permission: permissionResult,
          eligibilityContext: {
            headless: invocationPermissionContext.headless === true,
            forceModal: permissionResult.forceModal === true,
            approvalReasonPrefix: approvalReasonPrefix ?? null,
          },
        },
        rationaleResumeContext.runtime,
      );
      if (!prepared.ok) {
        return returnRationaleResumeBlock(
          prepared.reason,
          finalInput,
          permissionResult,
        );
      }
      rationaleResumeContext.prepared = prepared.value;
    }
    const unattendedReview = permissionResult.pipelineRequest?.unattended !== undefined &&
      permissionResult.reviewer?.route === "headless" && permissionResult.reviewer.verdict === undefined;
    if (permissionResult.decision === "deny" && !unattendedReview) {
      const msg = permissionResult.reasonCode === HEADLESS_HOST_RULE_REQUIRED_CODE ? permissionResult.reason
        : t("be_executor.permBlockDeny", { name: toolUse.name, source, trust, reason: permissionResult.reason });
      const hostDenial = permissionResult.reasonCode === HEADLESS_HOST_RULE_REQUIRED_CODE ? HEADLESS_HOST_RULE_REQUIRED_CODE
        : isNoApproverDenial(permissionResult.reasonCode) ? "no-approver" : undefined;
      return finishAuthorizationRefusal(msg, permissionResult, hostDenial ? { endMeta: { ...meta, hostDenial } } : undefined);
    }
    if (unattendedReview || permissionResult.decision === "ask" && !rationaleResumeContext?.prepared) {
      if (invocationPermissionContext.headless === true || permissionResult.reviewer?.route === "headless") {
        const headlessReviewerRoute =
          permissionResult.reviewer?.route === "headless";
        if (!headlessReviewerRoute) {
          const headlessDeny: PermissionCheckResult = {
            decision: "deny", provenance: HOST_PROVENANCE,
            reason: NO_APPROVER_MESSAGE,
            };
          const msg = t("be_executor.permBlockHeadlessDeny", {
            name: toolUse.name,
            source,
            reason: headlessDeny.reason,
          });
          return finishAuthorizationRefusal(msg, headlessDeny, { endMeta: { ...meta, hostDenial: "no-approver" } });
        }
        const reviewerResult = await dispatchReviewerForHeadlessImpl(
          services.permissionManager,
          toolUse.name,
          source,
          invocationCategory,
          tool.pathFields ?? [],
          finalInput,
          invocationAllowedScope.directories,
          sensitivePathPattern ? [sensitivePathPattern] : [],
          invocationPermissionContext,
          evaluationContext,
          // Issue #664 P1 — sandbox-write attestation (see interactive
          // call site for rationale).
          sandboxAttestation,
          callbacks,
          meta,
          approvalPurpose,
          hostShellExecutionPlan,
          abortSignal,
          auditInput,
          sessionId,
          permissionResult,
        );
        if (abortSignal?.aborted) {
          return withHostShellExecutionPlan(
            await returnUserAbort(abortDeps(finalInput)),
          );
        }
        if (reviewerResult.allowed) {
          permissionResult = reviewerResult.permissionResult;
        } else {
          return finishAuthorizationRefusal(reviewerResult.message, reviewerResult.permissionResult,
            isNoApproverDenial(reviewerResult.permissionResult.reasonCode) ? { endMeta: { ...meta, hostDenial: "no-approver" } } : undefined);
        }
      }
    }
    // A prepared resume whose own card turned the ask into an allow goes through the same receipt consumer; prepare already refused unrelated drift.
    if (permissionResult.decision === "ask" || rationaleResumeContext?.prepared && permissionResult.decision === "allow") {
      if (rationaleResumeContext?.prepared) {
        const permHook = await runScriptHook(
          services.scriptHookManager,
          "perm",
          toolUse.name,
          source,
          invocationCategory,
          finalInput,
          sessionId,
          invocationPermissionContext,
          tool.mcpServerId,
          tool.pluginId,
          undefined,
          undefined,
          tool.pluginGeneration !== undefined,
          abortSignal,
        );
        if (abortSignal?.aborted) return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
        if (permHook.decision === "deny") {
          return returnRationaleResumeBlock(
            "permission-request hook denied the sealed action: " +
              permHook.reason,
            finalInput,
            scriptHookRefusal(permHook),
            hookChainFromDispatch("perm", permHook),
          );
        }
        try {
          await auditCurrentPermissionAsk(
            toolUse.name,
            source,
            invocationCategory,
            finalInput,
            permissionResult,
            executionCwd,
            invocationPermissionContext,
            targetFilePath,
          );
        } catch (error) {
          return returnRationaleResumeBlock(
            "permission ask audit failed: " +
              errorMessage(error),
            finalInput,
            permissionResult,
          );
        }
        if (abortSignal?.aborted) {
          return returnRationaleResumeBlock(
            "resume was aborted before allow-once receipt consumption",
            finalInput,
            permissionResult,
          );
        }
        const authorized = await authorizeRationaleResume(
          rationaleResumeContext.prepared,
        );
        if (!authorized.ok) {
          return returnRationaleResumeBlock(
            authorized.reason,
            finalInput,
            permissionResult,
          );
        }
        rationaleResumeContext.authorized = authorized.value;
        permissionRecheckResult = permissionResult;
        permissionResult = {
          ...permissionResult,
          decision: "allow",
          reason: "host-authentic rationale allow-once receipt consumed",
          provenance: authorized.value.provenance,
          };
      } else if (invocationPermissionContext.approvalSurface === "unavailable") {
        return finishAuthorizationRefusal(NO_APPROVER_MESSAGE, permissionResult, { endMeta: { ...meta, hostDenial: "no-approver" } });
      } else if (services.approvalGate) {
        // The user already denied this exact call in this turn: refuse it without asking again.
        const deniedCall = deniedCallKey({
          source, toolName: toolUse.name, input: finalInput, pathFields: tool.pathFields ?? [], cwd: executionCwd, canonicalTargets,
          terminal: hostTerminalScope,
        });
        if (deniedEarlierInTurn(deniedCall)) {
          return finishAuthorizationRefusal(t("be_executor.approvalDeniedEarlierInTurn", { name: toolUse.name }),
            refusal("user denied this call earlier in the turn", HOST_PROVENANCE));
        }
        const hostTerminalFacts = hostTerminalApprovalFacts(tool, invocationPermissionContext.approvalMemory, finalInput.command);
        const classifyCurrentRule = () => classifyApprovalRuleVerdict({
            toolName: toolUse.name,
            source,
            category: invocationCategory,
            pathFields: tool.pathFields ?? [],
            finalInput,
            approvalCacheKey,
            executionCwd,
            allowedDirectories: invocationAllowedScope.directories,
            sensitivePathsAdjacent: sensitivePathPattern ? [sensitivePathPattern] : [],
            context: invocationPermissionContext,
            sandboxAttestation,
            mcpServerId: tool.mcpServerId,
            workerId: tool.workerId,
            pluginId: tool.pluginId,
            hostShellExecutionPlan,
            ...(hostTerminalFacts.sandboxCapability ? { sandboxCapability: hostTerminalFacts.sandboxCapability } : {}),
          });
        const approvalRuleAssessment = permissionResult.reviewer?.verdict === undefined && permissionResult.forceModal !== true && !isDirectRuleAsk(permissionResult.reasonCode) && !permissionResult.pipelineRequest?.userOwnedSurface
          ? classifyCurrentRule() : undefined;
        // A forced card is graded for display only: it carries the verdict, never a rule basis.
        const forcedCardVerdict = permissionResult.reviewer?.verdict === undefined && permissionResult.forceModal === true && !isDirectRuleAsk(permissionResult.reasonCode) && !permissionResult.pipelineRequest?.userOwnedSurface
          ? approvalCardRuleVerdict(classifyCurrentRule().verdict, true, permissionFloorCode(permissionResult.reasonCode), permissionResult.pipelineRequest?.competingFloor?.code) : undefined;
        const { conversationAnswers: answers, approvalMemory } = invocationPermissionContext;
        const editsFiles = isProjectFileEdit(tool) && approvalMemory?.kind === "key" && !approvalMemory.key.startsWith("apply_patch-delete:");
        const fileAnswerOffered = editsFiles && permissionResult.pipelineRequest?.conversationOffered === true && !isDirectRuleAsk(permissionResult.reasonCode);
        const approvalRequestId = context.cardRequestId ?? randomUUID();
        const scheduleFilesProject = source === "builtin" ? tool.scheduleFilesProject?.(finalInput, { sessionId }) : undefined;
        const approvalCard = services.permissionManager ? openPendingAnswerCard(services.permissionManager, permissionResult,
          () => checkCurrentPermission?.() ?? { decision: "deny", reason: "Permission manager is unavailable" }, "stale-refused",
          { gate: services.approvalGate, requestId: approvalRequestId, action: cardAction, uses: ["rule-save", ...answerUses] }) : undefined;
        const approvalPolicyEpoch = approvalCard?.epochs.epoch;
        const readjudicationAssessment = source === "plugin" && context.pluginRuntimeInstance !== undefined &&
          permissionResult.forceModal !== true && !isDirectRuleAsk(permissionResult.reasonCode) && !evaluationContext.headless &&
          !permissionResult.pipelineRequest?.userOwnedSurface &&
          (permissionResult.reviewer?.verdict?.level === "high" || approvalRuleAssessment?.verdict.level === "high")
          ? approvalRuleAssessment ?? classifyCurrentRule() : undefined;
        const readjudicationBasis = readjudicationAssessment?.verdict.level === "high"
          ? createPluginReadjudicationBasis({
              toolName: toolUse.name, source, pluginId: tool.pluginId, category: invocationCategory,
              finalInput, executionCwd, trustOrigin: invocationPermissionContext.trustOrigin, approvalCacheKey,
              ruleVerdict: readjudicationAssessment.verdict,
              reviewerVerdict: permissionResult.reviewer?.verdict, reviewerOutcome: permissionResult.reviewer?.outcome,
              runtimeInstance: context.pluginRuntimeInstance, sandboxCapability: readjudicationAssessment.ctx.sandboxCapability,
            }) : undefined;
        const approvalRequest = {
          ...(commandRoute === undefined ? {} : { commandRoute }),
          id: approvalRequestId,
          ...(context.cardRequestId === undefined ? {} : {
            onSettled: (answer: ApprovalDecision) => {
              assertIssuedConversationShellRoute(hostShellExecutionPlan);
              admitApprovalAnswer(answer, { requestId: approvalRequestId, toolName: toolUse.name, toolUseId: toolUse.id });
              services.invocationTerminal.selectRationaleDenial(answer, "user denied approval request");
            },
          }),
          invocationToolUseId: toolUse.id,
          ...browserApprovalCardFacts(tool, invocationPermissionContext.approvalMemory),
          ...(permissionResult.forceModal === true
            ? {
                // Forced floors consume consent for this invocation only; the sandbox-unavailable floor may also allow later shells and hooks for the session.
                allowedChoices: fileAnswerOffered ? ["allow-once", "allow-session", "deny-once"] as const : ["allow-once", "deny-once"] as const,
                durableApprovalRecordAllowed: false as const,
                forceExplicit: true as const,
                ...(approvalPolicyEpoch !== undefined && offersFloorSessionAllow(permissionResult) &&
                    !(context.hostTerminalReapproval && permissionResult.pipelineRequest?.manualRerun)
                  ? { floorSessionAllowed: true as const, floorSessionPolicyEpoch: approvalPolicyEpoch } : {}),
              }
            : {}),
          ...(approvalPolicyEpoch !== undefined && permissionResult.pipelineRequest?.shellConversationSubject !== undefined &&
              permissionResult.pipelineRequest.shellConversationGranted !== true && !context.hostTerminalReapproval
            ? { shellConversationSubject: permissionResult.pipelineRequest.shellConversationSubject, shellConversationPolicyEpoch: approvalPolicyEpoch } : {}),
          // A helper's card stands in its conversation: the answers that are looked up for the whole conversation are kept there.
          ...(answers !== undefined && (permissionResult.pipelineRequest?.shellConversationSubject !== undefined || editsFiles)
            ? { answerSessionId: () => answers.sessionIds().at(-1) } : {}),
          ...(hostShellExecutionPermitBinding === undefined || !hostShellRequiresExplicitApproval ? {} : { hostShellExecutionPermitBinding }),
          ...(isGitBashHostPlan(hostShellExecutionPermitBinding?.plan) && exactRulePassesUnsandboxedShellAsk(hostShellExecutionPermitBinding?.plan) &&
              permissionResult.pipelineRequest?.floor?.code === "sandbox-unavailable" && !permissionResult.pipelineRequest.competingFloor &&
              !permissionResult.pipelineRequest.secretRead && !permissionResult.pipelineRequest.exfiltration && !permissionResult.pipelineRequest.manualRerun &&
              preparedShellInvocation !== undefined
            ? { gitBashRuleEnvironment: preparedShellFacts(preparedShellInvocation).environment } : {}),
          ...(processCwd === undefined ? {} : { processCwd }),
          // A guest-routed shell shows the substrate the reviewer graded, not
          // the host plan of a child that never spawns.
          ...(hostShellExecutionPlanAudit === undefined
            ? {}
            : invocationPermissionContext.disposableSubstrate === undefined
              ? { executionPlan: hostShellExecutionPlanAudit }
              : {
                  sandboxCapability: disposableContainerCapability(
                    invocationPermissionContext.disposableSubstrate,
                  ),
                }),
          category: "tool" as const,
          ownerUnattended: startedOnCommandLine(invocationPermissionContext.start),
          toolName: toolUse.name,
          toolCategory: invocationCategory,
          // Attribute the modal and every audit row to the conversation whose
          // turn is blocked on it. Sub-agents and side chats reach this line
          // with their own session id.
          ...(sessionId === undefined || invocationPermissionContext.unattributedApproval ? {} : { sessionId }),
          // Host-only; the gate keeps it out of the renderer payload.
          ...(remoteControllerOrigin === undefined
            ? {}
            : { remoteControllerOrigin }),
          ...(invocationPermissionContext.remoteControllerAuthority === undefined
            ? {}
            : { remoteControllerAuthority: invocationPermissionContext.remoteControllerAuthority }),
          reviewerVerdict: permissionResult.reviewer?.verdict,
          ...(approvalRuleAssessment ? { ruleVerdict: approvalRuleAssessment.verdict, approvalRuleBasis: approvalRuleAssessment.basis } : {}),
          ...(forcedCardVerdict ? { ruleVerdict: forcedCardVerdict } : {}),
          reviewerOutcome: permissionResult.reviewer?.outcome,
          reviewerApprovalBasis: permissionResult.reviewer?.approvalBasis,
          ...(readjudicationBasis === undefined ? {} : { readjudicationBasis }),
          // Hard policy/A2A asks are per invocation. A reviewer failure alone
          // remains an ordinary human decision that may be remembered exactly.
          ...(permissionResult.forceModal === true
            ? { durableApprovalRecordAllowed: false as const } : {}),
          ...(approvalPurpose ? { approvalPurpose } : {}),
          args: finalInput,
          reason: approvalReasonPrefix
            ? `${approvalReasonPrefix} ${permissionResult.reason}`
            : permissionResult.reason,
          // Preserve the originating principal separately from display text.
          ...(approvalReasonPrefix ? { approvalReasonPrefix } : {}),
          source: source as ToolSource,
          ...(source === "plugin" && tool.pluginId ? { sourcePluginId: tool.pluginId } : {}),
          createdAt: Date.now(),
          ...(approvalRequestTarget(targetFilePath, linkedTargets, permissionResult.reasonCode) ? { target: approvalRequestTarget(targetFilePath, linkedTargets, permissionResult.reasonCode) } : {}),
          ...approvalTargetAbsence(toolUse.name, source, approvalRequestTarget(targetFilePath, linkedTargets, permissionResult.reasonCode), executionCwd),
          ...approvalReasonFields(permissionResult, { fileTarget: targetFilePath !== undefined && invocationCategory !== "shell", shell: invocationCategory === "shell", commandText: { command: finalInput.command, powerShell: isCanonicalPowerShellTool(tool) },
            externalContentNote: hostTerminalFacts.hostTerminal?.afterExternalContent === true,
            surfaceReviewFallback: userOwnedSurfaceCardFacts(permissionResult).userOwnedSurfaceReviewFallback === true }),
          sensitivePathPattern,
          trustOrigin: invocationPermissionContext.trustOrigin,
          // Propagate approvalCacheKey so renderer record key
          // matches dispatchReviewer lookup key — end-to-end symmetry.
          ...(approvalCacheKey ? { approvalCacheKey } : {}),
          ...(invocationPermissionContext.approvalMemory
            ? { approvalMemory: invocationPermissionContext.approvalMemory }
            : {}),
          // Canonical host shells expose only their sealed safe projection;
          // non-host-shell routes retain their existing capability display.
          ...(hostShellExecutionPlanAudit === undefined
            ? {
                sandboxCapability: resolveReviewerSandboxCapability(
                  source,
                  toolUse.name,
                  tool.mcpServerId,
                  tool.workerId,
                  tool.pluginId,
                  undefined,
                  invocationPermissionContext.disposableSubstrate,
                ),
              }
            : {}),
          ...mcpIsolationCardFact(tool),
          ...hostTerminalFacts,
          ...userOwnedSurfaceCardFacts(permissionResult),
          ...(context.hostTerminalReapproval && !permissionResult.forceModal &&
              permissionResult.pipelineRequest?.userOwnedSurface?.kind === "host-terminal"
            ? { userOwnedSurfaceReviewFallback: true as const, reasonCode: undefined } : {}),
          evaluationContext,
          ...(scheduleFilesProject === undefined ? {} : { scheduleFiles: { project: scheduleFilesProject } }),
        };

        const permHook = await runScriptHook(
          services.scriptHookManager,
          "perm",
          toolUse.name,
          source,
          invocationCategory,
          finalInput,
          sessionId,
          invocationPermissionContext,
          tool.mcpServerId,
          tool.pluginId,
          undefined,
          undefined,
          tool.pluginGeneration !== undefined,
          abortSignal,
        );
        if (abortSignal?.aborted) return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
        if (permHook.decision === "deny") {
          const msg = t("be_executor.hookPermissionBlock", {
            reason: permHook.reason,
          });
          return finishAuthorizationRefusal(msg, scriptHookRefusal(permHook), {
            hookChain: hookChainFromDispatch("perm", permHook),
          });
        }

        if (!permissionResult.reviewer) {
          emitPermissionReview(callbacks, { status: "needs_approval", toolName: toolUse.name, toolCategory: invocationCategory, source: source as ToolSource, ...meta });
        }

        // §F3: requestAndWait 실패 시 감사 로그 보장 후 deny-once 처리
        assertIssuedConversationShellRoute(hostShellExecutionPlan);
        let decision: ApprovalDecision;
        try {
          await auditCurrentPermissionAsk(
            toolUse.name,
            source,
            invocationCategory,
            finalInput,
            permissionResult,
            executionCwd,
            invocationPermissionContext,
            targetFilePath,
          );
          if (abortSignal?.aborted) {
            return withHostShellExecutionPlan(
              await returnUserAbort(abortDeps(finalInput)),
            );
          }
          const approvalPort: Pick<ApprovalPort, "requestAndWait"> = services.approvalGate;
          onCardOpens?.();
          decision = await approvalPort.requestAndWait(bindPendingAnswerRequest({
            ...(verifiedShellCommand ? { verifiedShellCommand } : {}),
            ...(hostShellExecutionPlan === undefined ? {} : { hostShellExecutionPlan }),
            ...approvalRequest,
            // The other half of the abort check just above. That one refuses
            // to open a dialog for a turn already stopped; this one is what
            // lets the gate stop waiting when the stop arrives afterwards,
            // instead of holding the turn's lease until its own timer expires.
            ...(abortSignal === undefined ? {} : { abortSignal }),
          }, approvalCard));
          personAsked = true;
        } catch (approvalErr) {
          const msg = t("be_executor.approvalGateError", {
            name: toolUse.name,
            error:
              errorMessage(approvalErr),
          });
          return finishAuthorizationRefusal(msg, refusal(`approval gate error: ${errorMessage(approvalErr)}`, HOST_PROVENANCE));
        }
        if (!abortSignal?.aborted) assertIssuedConversationShellRoute(hostShellExecutionPlan);
        // Outside the gate-error handling above: an answer to another card ends this call as the host's own failure.
        admitApprovalAnswer(decision, { requestId: approvalRequestId, toolName: toolUse.name, toolUseId: toolUse.id });

        // A turn the user stopped did not deny anything. The gate answers
        // deny-once when it unparks on the abort, which is the correct
        // fail-closed permission answer, but recording it as the outcome would
        // put the owner refusing this specific call into the transcript.
        // Report the stop, exactly as the pre-ask check above does. A deny the person already answered is
        // still theirs when a stop lands before this resumes, and is recorded below as theirs.
        if (abortSupersedesApprovalDecision(abortSignal, decision)) {
          return withHostShellExecutionPlan(
            await returnUserAbort(abortDeps(finalInput)),
          );
        }

        // This is intentionally immediately after the local decision. A P2
        // share revoke that won while the modal was visible must beat the
        // newly returned allow-once before it can reach the execution stage.
        let answerVerdict: NonNullable<typeof approvalCard>["verdict"];
        if (services.permissionManager && approvalCard) {
          const policyMoved = services.permissionManager.getPolicyEpoch() !== approvalCard.epochs.epoch;
          personAnswerStands(approvalCard, decision);
          answerVerdict = approvalCard.verdict ?? { kind: "policy-changed" };
          if ("fresh" in answerVerdict && (policyMoved || answerVerdict.kind === "stale")) permissionResult = answerVerdict.fresh;
        }
        const cardAnswer = answerVerdict?.kind === "stands" ? answerVerdict.proof : undefined;
        // A stale Allow refuses this call and names why; a stale Deny is reported as the person's Deny below.
        const staleAllow = answerVerdict?.kind === "stale" && decision.choice.startsWith("allow") && !isHostApprovalRejectedDecision(decision);
        const recheckFailure = answerVerdict?.kind === "recheck-failed" ? answerVerdict.reason : undefined;
        let approvalInvalidationReason = isSettledRefusal(decision) ? undefined : recheckFailure ?? (answerVerdict?.kind === "policy-changed"
          ? "Permission policy changed while approval was pending"
          : !isRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)
            ? "remote-controller-revoked"
            : answerVerdict?.kind === "denied" ? answerVerdict.fresh.reason
              : staleAllow ? t("be_executor.answerQuestionChanged") : undefined);
        // The allow the person asked this card to remember is written only now: the answer stands and nothing above refuses the call.
        if (approvalInvalidationReason === undefined && approvalCard) {
          approvalInvalidationReason = (await saveStandingAnswerRule(approvalCard, decision)).refusal;
          if (abortSupersedesApprovalDecision(abortSignal, decision)) {
            return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
          }
        }
        if (approvalInvalidationReason !== undefined) {
          const reason = approvalInvalidationReason;
          const msg = t("be_executor.permBlockDeny", {
            name: toolUse.name,
            source,
            trust,
            reason,
          });
          const durationMs = Date.now() - startTime;
          const revokedPermission: PermissionCheckResult = {
            decision: "deny", provenance: recheckFailure === undefined ? RULE_PROVENANCE : HOST_PROVENANCE,
            reason,
          };
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
          await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, revokedPermission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
          return withHostShellExecutionPlan({
            tool_use_id: toolUse.id,
            content: msg,
            is_error: true,
            hostRefused: true,
            refusedBeforeRun: true,
            durationMs,
          });
        }
        // The window records nothing for a forced card, so its answer for the conversation is kept here, as it would be before the read.
        if (fileAnswerOffered && cardAnswer !== undefined && decision.choice === "allow-session") {
          const identity = approvalCacheKeyIdentity(approvalCacheKey, approvalMemory);
          await recordApproval(toolUse.name, canonicalStringify(finalInput), source, { scope: "session", sessionId: answers?.sessionIds().at(-1) ?? sessionId,
            verdictAtApproval: forcedCardVerdict?.level ?? "high", nlJustification: null, trustOrigin: invocationPermissionContext.trustOrigin,
            approvalCacheKey: identity, workingDirectoryIdentity: captureApprovalWorkingDirectory(executionCwd, identity?.memoryKey).identity });
        }
        if (hostShellExecutionPermitBinding !== undefined && hostShellRequiresExplicitApproval) hostShellAnswer = cardAnswer;
        const surfaceResolution = services.permissionManager ? await resolveUserOwnedSurfaceApproval({
          manager: services.permissionManager, gate: services.approvalGate, permission: permissionResult, decision,
          answer: cardAnswer, action: cardAction, uses: answerUses,
          request: { ...approvalRequest, abortSignal }, sessionId,
          review: async permission => await dispatchReviewerForInteractiveAutoImpl(services.permissionManager, toolUse.name, source, invocationCategory, tool.pathFields ?? [], finalInput, invocationAllowedScope.directories, sensitivePathPattern ? [sensitivePathPattern] : [], invocationPermissionContext, evaluationContext, sandboxAttestation, callbacks, meta, approvalPurpose, hostShellExecutionPlan, abortSignal, auditInput, sessionId, permission) ?? permission,
        }) : { permission: permissionResult, decision, answer: undefined, provenance: undefined };
        // Recheck the effective answer after the surface step in case a stop landed while it was pending.
        if (abortSupersedesApprovalDecision(abortSignal, surfaceResolution.decision)) {
          return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
        }
        permissionResult = surfaceResolution.permission;
        decision = surfaceResolution.decision;
        context.onApprovalDecision?.(decision);
        const manuallyApproved = decision.choice.startsWith("allow") &&
          !isHostApprovalRejectedDecision(decision);

        if (decision.choice.startsWith("deny")) {
          const hostFailure = surfaceResolution.provenance === undefined
            ? approvalFailureOutcome(decision, toolUse.name) : null;
          const cancelled = isHostApprovalCancelledDecision(decision);
          const deniedPermission = hostFailure?.permission ?? (surfaceResolution.provenance === undefined
            ? refusal("user denied approval request", answeredApprovalProvenance(decision))
            : refusal(permissionResult.reason, surfaceResolution.provenance));
          // The accepted deny is this attempt's outcome from here; a host row written during the save below keeps it.
          services.invocationTerminal?.select(deniedPermission);
          if (hostFailure === null && !cancelled && !isHostApprovalRejectedDecision(decision) && deniedPermission.provenance.kind === "answered") {
            noteDeniedInTurn(deniedCall);
          }
          // The deny is fixed: a browser_execute run stops its other calls before the deny-always save below awaits.
          if (!cancelled) context.onBrowserActionRefused?.();
          // deny-always: 영구 거부 규칙 추가
          if (
            decision.choice === "deny-always" &&
            deniedPermission.provenance.kind === "answered" &&
            services.permissionManager
          ) {
            const pattern =
              approvalCacheKey ?? decision.rememberPattern ?? toolUse.name;
            try {
              await services.permissionManager.addAlwaysDeniedPersist(pattern);
            } catch (error) {
              // The rule store refuses writes while boot refuses the home folder, and the save can fail on I/O. This call
              // stays denied; a legacy pattern's deny was already added in memory and lasts this session.
              log.warn(`deny-always for ${toolUse.name} was not saved; it lasts at most this session: ${errorMessage(error)}`);
            }
          }
          const msg = hostFailure?.content ?? pageOnlyRefusalText(decision, toolUse.name) ?? (permissionResult.decision === "deny" ? permissionResult.reason : t("be_executor.approvalDeniedByUser", {
            name: toolUse.name,
          }));
          const durationMs = Date.now() - startTime;
          // finalInput matches the args the user actually saw + denied via
          // approvalRequest — never log stale pre-hook input here.
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(
            toolUse.name,
            msg,
            true,
            meta,
            undefined,
            durationMs,
          );
          await (cancelled ? context.auditCancelledToolCall : auditCurrentToolCall)(
            sessionId,
            toolUse.name,
            source,
            trust,
            finalInput,
            msg,
            true,
            startTime,
            deniedPermission,
            Infinity,
            invocationPermissionContext,
            invocationCategory,
            executionCwd,
          );
          return withHostShellExecutionPlan({
            tool_use_id: toolUse.id,
            content: msg,
            is_error: true,
            ...(!cancelled && { hostRefused: true as const }),
            refusedBeforeRun: true,
            durationMs,
          });
        }

        // `allow-always` for a normal approval card is already recorded as an
        // exact tuple in Store B before the gate resolves. Do not also create a
        // glob-matched Store A rule from a tool name or cache key: that would
        // silently widen "this tool + this input" into tool-wide permission.
        // Out-of-directory approvals are handled earlier by invocation-runner
        // and retain their explicit reviewed-parent persistence contract.
        humanApproved = surfaceResolution.answer;
        scheduleFilesOn = scheduleFilesProject !== undefined && services.approvalGate.consumeScheduleFilesAnswer(decision);
        approvedPolicyEpoch = services.permissionManager?.getPolicyEpoch();
        // Without a permission manager no card is judged, so the allow carries no standing answer and reaches no permit.
        if (services.permissionManager ? humanApproved !== undefined : manuallyApproved) permissionResult = answeredPermission({
          ...permissionResult,
          decision: "allow",
          reason: `user approved approval request (${decision.choice})`,
        }, decision);
        // allow-once / allow-always: 실행 계속
      } else {
        // §F4: approvalGate 미연결 시 fail-closed — 모든 ask 결정을 차단
        const msg = t("be_executor.approvalGateMissing", {
          name: toolUse.name,
          source,
          reason: permissionResult.reason,
        });
        const durationMs = Date.now() - startTime;
        log.error(msg);
        return finishAuthorizationRefusal(msg, refusal(`approval gate missing: ${permissionResult.reason}`, HOST_PROVENANCE), { durationMs });
      }
    }
  }

  if (rationaleResumeContext && !rationaleResumeContext.authorized) {
    return returnRationaleResumeBlock(
      "current permission path did not produce an eligible sealed resume authorization",
      finalInput,
      permissionResult,
    );
  }

  const ruleProofStands = hostShellAllowRuleDecision !== undefined && permissionResult === hostShellAllowRuleDecision;
  const boundCard = processCwd !== undefined && "directory" in processCwd && processCwd.directory.held;
  if (hostShellExecutionPermitBinding !== undefined && (hostShellRequiresExplicitApproval || boundCard || permissionResult?.pipelineRequest?.shell?.verifiedHostRead === true) &&
      hostShellAnswer === undefined && !(personAsked && hostShellRequiresExplicitApproval) && !ruleProofStands && permissionResult?.reasonCode !== HEADLESS_HOST_RULE_REASON_CODE &&
      permissionResult?.decision === "allow") {
    recordHostShellPolicyAuthorization(hostShellExecutionPermitBinding, humanApproved);
  }

  return {
    outcome: "authorized",
    humanApproved,
    scheduleFilesOn,
    approvedPolicyEpoch,
    permissionRecheckResult,
    checkCurrentPermission,
    authorizeGrepCandidate,
    checkCurrentHostTerminalPermission,
    hostTerminalRuleVersions,
    permissionResult,
    hostShellAnswer,
    // Only while no later lane replaced the rule decision: a reviewer, hook or
    // approval that rewrote it owns the outcome instead.
    hostShellAllowRuleDecision: permissionResult === hostShellAllowRuleDecision
      ? hostShellAllowRuleDecision
      : undefined,
  };
}
