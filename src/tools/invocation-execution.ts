import { floorFromFileReads, onlyFileReads as readOnlyFiles, typedAddressesHoldIn } from "../shared/turn-content.js";
import { nobodyToAsk, startedOnCommandLine } from "../shared/turn-start.js";
import { RunTrustCell } from "../engine/turn/trust-origin.js";
import type { ApprovalPort } from "../permissions/approval-gate.js";
import type { CommandRoute } from "../shared/agent-observation.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { isNativeShellRequest } from "../permissions/headless-decisions.js";
import { isHostRefusal, markHostRefusal, LOCAL_FETCH_REFUSAL, LOCAL_FETCH_REFUSAL_IN_SCHEDULE, UNANSWERED_ACTIVATION } from "./host-refusal.js";
import { isShellExecutableRefusal, markShellExecutableRefusal } from "./shell-executable-guard.js";
import { sessionAuthorityWithheld, unattendedApprovalDenial } from "../shared/turn-extension-policy.js";
import { appendToolInvocationAudit, trackDetachedToolInvocation } from "./invocation-ledger.js";
import { isHostExitAbort } from "../shared/host-exit-abort.js";
import { isExtensionSwitchedOffAbort } from "../shared/extension-switched-off-abort.js";
import type { ToolAuditTerminationReason } from "./executor-contract.js";
import { HEADLESS_HOST_RULE_REASON_CODE, HEADLESS_HOST_RULE_REQUIRED_CODE, otherPrincipalFloor, permissionFloorCode, RULE_ASK_NO_APPROVER_CODE } from "../permissions/decision-pipeline.js";
import { type AnswerEpochs, answerEpochsOf, onlyMemoryRulesChangedSince, bindPendingAnswerRequest, openPendingAnswerCard, pendingQuestionStillAsked, personAnswerStands, saveStandingAnswerRule, standingAnswerFor, toolUseAction, type StandingAnswer, type StandingAnswerUse } from "../permissions/pending-answer-policy.js";
import { dispatchReviewerForInteractiveAuto } from "./pipeline/reviewer-dispatch.js";
import { mcpIsolationCardFact } from "./pipeline/mcp-isolation-card-fact.js";
import { userOwnedSurfaceCardFacts, resolveUserOwnedSurfaceApproval } from "./pipeline/user-owned-surface.js";
import { EXACT_HOST_RULE_REASON_CODE, GIT_BASH_HOST_RULE_REASON_CODE, IN_PROJECT_READ_ONLY_REASON_CODE, NO_APPROVER_MESSAGE, offersFloorSessionAllow, SHELL_CONVERSATION_REASON_CODE, VERIFIED_HOST_READ_REASON_CODE } from "../permissions/decision-pipeline.js";
import { checkReplayRootBinding, type ReplayRootBinding } from "../permissions/reviewer/replay-root-binding.js";
import { attachSandboxBlock, sandboxBlockForResult, type SandboxBlock } from "../shared/sandbox-block.js";
import { admitApprovalAnswer, ApprovalReceiptError, answeredApprovalProvenance, answeredRecordForAction, approvalReasonFields, approvalRequestTarget, approvalTargetAbsence, bindDestinationRuleAskDisplay, HOST_PROVENANCE, isHostApprovalCancelledDecision, isHostApprovalRejectedDecision, provenanceTrustOrigin, RULE_PROVENANCE, type ApprovalDecision } from "../permissions/approval-gate.js";
import type { PermissionEvaluationContext } from "../permissions/evaluation-context.js";
import type { ApprovalPurposeSuggestion } from "../shared/permission-review-status.js";
import { approvalCardRuleVerdict, classifyApprovalRuleVerdict } from "./pipeline/approval-memory-skip.js";
import { createPluginReadjudicationBasis } from "../permissions/plugin-readjudication-evidence.js";
import { abortSupersedesApprovalDecision, answeredPermission, approvalFailureOutcome, BrowserApprovalError, browserApprovalErrorOf, hostShutdownDenial, isSettledRefusal, refusal, userAbortRefusal } from "./pipeline/approval-outcome.js";
import { hostTerminalApprovalFacts } from "./pipeline/host-terminal-approval.js";
import { disposableContainerCapability, resolveReviewerSandboxCapability } from "../permissions/sandbox-capability.js";
import type { ToolOutputArtifactInfo, ToolOutputCapture } from "../shared/tool-output-artifact.js";
import type { ApprovalRequestInput, LinkedApprovalTarget } from "../permissions/approval-gate.js";
import { randomUUID } from "node:crypto";
import type { PermissionCheckResult } from "../permissions/permission-manager.js";
import { HOST_TERMINAL_PERMISSION_CHANGED, issueHostTerminalWriteAuthority, type HostTerminalWriteAuthority } from "../permissions/host-terminal-write-authority.js";
import type { ToolExecutionAuditMetadata } from "./pipeline/permission-decision.js";
import { isPiiRedactionEnabled, maskSensitiveData } from "../audit/dlp-filter.js";
import { emitEffectShadowLog } from "../permissions/reviewer/risk-shadow-log.js";
import { runWithEffectLedger, type EffectLedger } from "../permissions/effect-ledger.js";
import { runWithToolExecutionCwd } from "./execution-context.js";
import { runWithAgentObservationInvocation } from "./agent-observation-context.js";
import { preparedShellCommand } from "./prepared-shell-invocation.js";
import { screenEgressRequest } from "../permissions/reviewer/risk-classifier.js";
import { isCanonicalBashTool, isCanonicalPowerShellTool } from "./shell-tools.js";
import { browserActionToolOf, browserApprovalCardFacts, isBrowserActionTool, isCanonicalBrowserFetchTool, isCanonicalBrowserTool } from "./browser-tools.js";
import { BROWSER_CODE_METHODS, BROWSER_TOOL, browserOrigin, type BrowserToolName } from "../shared/browser-tools.js";

import { assertToolResultTokenCap, MIN_TOOL_RESULT_TOKENS, trimOversizedToolResult } from "../shared/tool-result-trim.js";
import { validateExternalUrl } from "../shared/external-url.js";
import { isCanonicalWebFetchTool } from "./web-fetch.js";
import { runWithEffectGateContext, type EffectApprovalRefusal } from "../permissions/effect-enforcement.js";
import { CHOKEPOINT_EFFECT } from "../permissions/effect-kind.js";
import type { HostShellExecutionPermitBinding } from "../permissions/host-shell-execution-permit.js";
import { HeadlessHostRuleRequiredError, HOST_SHELL_AUTHORIZATION_REVOKED_ERROR, mintHostShellExecutionPermit, recordHostShellPolicyAuthorization } from "../permissions/host-shell-execution-permit.js";
import { assertIssuedConversationShellRoute, ConversationShellRouteChangedError } from "../permissions/host-shell-execution-plan-issuance.js";
import { resolveEffectiveCeilingMs, runWithCeiling, type ToolCeilingOutcome } from "./executor-ceiling.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { isTypedOwnAddressUrl } from "../permissions/egress-runtime.js";
import { isRemoteControllerBoundToSession, refreshRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import {
  A2A_CAUSAL_CONTEXT_METADATA_KEY,
  isA2AAgentCausalContext,
  type A2AAgentCausalContext,
} from "../engine/a2a-agent-message-envelope.js";
import { TOOL_RESULT_READ_MAX_CHARS } from "../shared/bounded-tool-output.js";
import { TOOL_RESULT_CHUNK_READER_METADATA_KEY } from "./tool-result-chunk.js";
import { t } from "../i18n/index.js";
import { fileTargetSealFailureKey, type TargetSeal } from "../permissions/target-seal.js";
import { createLogger } from "../lib/logger.js";
import { resolveOwnerPluginSandboxRoot } from "../plugins/plugin-storage-layout.js";
import { unknownFieldNote, withInputNote, type Tool } from "./base.js";
import type { RuntimePlugin } from "../plugins/types.js";
import type { HookRunner } from "../hooks/hook-runner.js";
import { HookInputMutationRequest } from "../hooks/hook-influence.js";
import type { HostShellExecutionPlan, HostShellExecutionPlanAuditProjection } from "../permissions/host-shell-execution-plan.js";
import type { ExecutionGrant } from "../permissions/execution-router.js";
import type {
  ToolCategory,
  ToolExecutionContext,
  ToolResultImage,
  ToolSource,
  TrustLevel,
} from "./types.js";
import {
  hookChainFromDispatch,
  mergeHookChains,
} from "./pipeline/audit-entries.js";
import { emitPermissionReview, emitToolStart } from "./pipeline/display-mask.js";
import { returnUserAbort } from "./pipeline/invocation-context.js";
import {
  finishRationaleResume,
  startRationaleResume,
} from "./pipeline/rationale-resume-runner.js";
import {
  runScriptHook,
  scriptHookRefusal,
  type InvocationRunnerServices,
} from "./invocation-services.js";
import type {
  AuditWriter,
} from "./pipeline/audit-writer.js";
import {
  RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT,
  type ExecuteOptions,
  type HostPluginAuthLifecycle,
  type ToolCallMeta,
  type ToolExecutorCallbacks,
  type ToolPermissionContext,
  type ToolResult,
  type ToolUseBlock,
} from "./executor-contract.js";
import type { RationaleResumeExecutionContext } from "./invocation-runner.js";
import type { AuthorizedInvocation } from "./invocation-authorization.js";
import type { ResolvedPluginOperation } from "./plugin-operation-governance.js";
import {
  PluginOperationExecutionLeaseAbortedError,
  pluginOperationExecutionDomain,
  type PluginOperationPrincipal,
} from "../permissions/plugin-operation-grant.js";
import { errorMessage } from "../shared/error-message.js";
import { createMaskedProgressRelay, TOOL_OUTPUT_PROGRESS_METADATA_KEY } from "./tool-output-progress.js";
import { APPROVAL_MEMORY_SCOPE_METADATA_KEY } from "./approval-memory-context.js";
import { parseBrowserPreviewImage } from "../shared/browser-workspace.js";
import { unansweredRefusal } from "./headless-denial-notice.js";

const log = createLogger("executor");

class HandlerPermissionAskError extends Error {
  constructor() {
    super("Handler admission requires approval");
    this.name = "HandlerPermissionAskError";
  }
}

class HandlerApprovalRequiredError extends Error {
  constructor(readonly request: ApprovalRequestInput) {
    super("Handler admission requires human approval");
    this.name = "HandlerApprovalRequiredError";
  }
}

type AuditToolCall = (...args: Parameters<AuditWriter["auditToolCall"]>) => Promise<void>;

const SETTLED_NOTICE_MAX_CHARS = 500;

/** `notice`: the result's short host notice, restated after the cut so the limit never removes it. */
function boundInterruptionDetail(detail: string, notice?: string): string {
  if (detail.length <= TOOL_RESULT_READ_MAX_CHARS) return detail;
  const suffix = `\n[Settled detail truncated]${notice === undefined ? "" : `\n${notice.slice(0, SETTLED_NOTICE_MAX_CHARS)}`}`;
  return detail.slice(0, TOOL_RESULT_READ_MAX_CHARS - suffix.length) + suffix;
}

interface SettledToolDetail {
  raw: string;
  notice?: string;
  start: number;
  boundedLength: number;
}

function maskExecutionOutput(content: string, detail: SettledToolDetail | undefined, pii: boolean) {
  if (!detail) return maskSensitiveData(content, { pii });
  // Mask the complete diagnostic before truncation can remove a credential's
  // closing delimiter. The machine channel retains its bounded raw text.
  const prefix = maskSensitiveData(content.slice(0, detail.start), { pii });
  const settled = maskSensitiveData(detail.raw, { pii });
  const suffix = maskSensitiveData(content.slice(detail.start + detail.boundedLength), { pii });
  return {
    masked: prefix.masked + boundInterruptionDetail(settled.masked, detail.notice === undefined ? undefined : maskSensitiveData(detail.notice, { pii }).masked) + suffix.masked,
    detections: [...new Set([...prefix.detections, ...settled.detections, ...suffix.detections])],
  };
}

function satisfiesDeclaredReadResultStatus(
  value: unknown,
  successfulStatuses: readonly string[] | undefined,
): boolean {
  if (successfulStatuses === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const status = (value as Record<string, unknown>).status;
  return typeof status === "string" && successfulStatuses.includes(status);
}

export interface ExecutionStageContext {
  services: InvocationRunnerServices;
  tool: Tool;
  pluginRuntimeInstance?: RuntimePlugin;
  /** The batch keeps this object across hook input replacements. */
  originalToolUse: ToolUseBlock;
  toolUse: ToolUseBlock;
  source: ToolSource;
  trust: TrustLevel;
  invocationCategory: ToolCategory;
  /** Layer 1 read fence for this invocation; see ToolExecutionContext. */
  blockReadsOutsideWorkingDirectories: boolean;
  /** See ToolExecutionContext. */
  shellAnalysisLimitAdmitted?: true;
  finalInput: Record<string, unknown>;
  sessionId: string | undefined;
  invocationPermissionContext: ToolPermissionContext;
  rationaleResumeContext: RationaleResumeExecutionContext | undefined;
  returnRationaleResumeBlock: (
    reason: string,
    input: Record<string, unknown>,
    blockedPermission?: PermissionCheckResult,
    hookChain?: import("./pipeline/permission-decision.js").HookResult[],
  ) => Promise<ToolResult>;
  startTime: number;
  callbacks: ToolExecutorCallbacks | undefined;
  meta: ToolCallMeta;
  auditCurrentToolCall: AuditToolCall;
  /** Writes the attempt's row as a cancellation: a stop no permission decided. */
  auditCancelledToolCall: AuditToolCall;
  currentAuditMetadata: (
    input?: Record<string, unknown>,
  ) => ToolExecutionAuditMetadata;
  withHostShellExecutionPlan: (result: ToolResult) => ToolResult;
  permissionResult: PermissionCheckResult | undefined;
  /** The person's standing answer this action rests on; undefined when the policy decided it. */
  humanApproved: StandingAnswer | undefined;
  /** The person's own answer on the card, for the tool that offered the files switch. */
  scheduleFilesOn?: boolean;
  approvedPolicyEpoch?: string;
  permissionRecheckResult?: PermissionCheckResult;
  replayRootBinding?: ReplayRootBinding;
  approvedInvocation?: ExecuteOptions["approvedInvocation"];
  refreshApprovedInvocation?: ExecuteOptions["refreshApprovedInvocation"];
  onBrowserActionActing?: ExecuteOptions["onBrowserActionActing"];
  browserCallerAbortSignal?: ExecuteOptions["browserCallerAbortSignal"];
  onBrowserActionRefused?: ExecuteOptions["onBrowserActionRefused"];
  /** The file targets and project anchors the authorization judged; verified at handler admission. */
  fileTargetSeal?: TargetSeal;
  authorizeGrepCandidate?: ToolExecutionContext["authorizeGrepCandidate"];
  imageTargetPath?: string;
  abortSignal: AbortSignal | undefined;
  hostShellExecutionPermitBinding: HostShellExecutionPermitBinding | undefined;
  /** The kinds of use this call's cards declare for a standing answer. */
  answerUses: readonly StandingAnswerUse[];
  processCwd?: import("../permissions/approval-gate.js").ApprovalRequestInput["processCwd"];
  hostShellAnswer: StandingAnswer | undefined;
  hostShellAllowRuleDecision: PermissionCheckResult | undefined;
  hostShellExecutionPlan: HostShellExecutionPlan | undefined;
  executionRouteGrant?: ExecutionGrant;
  finalizeExecutionRouteGrant?: () => Promise<ExecutionGrant | undefined>;
  hostTerminalRoute?: { recheck(): Promise<void>; decidedBackend: string; backendIdentity(): string | undefined; floorPlan?: HostShellExecutionPlan };
  checkCurrentPermission?: AuthorizedInvocation["checkCurrentPermission"];
  hostTerminalRuleVersions?: () => readonly import("../core-protocol/messages.js").TerminalRuleVersion[] | undefined;
  checkCurrentHostTerminalPermission?: AuthorizedInvocation["checkCurrentHostTerminalPermission"];
  onHostTerminalWriteRefused?: (releasedGeneration: number, policyEpoch: string) => void;
  preparedShellInvocation?: import("./prepared-shell-invocation.js").PreparedShellInvocation;
  preCardPowerShellParse?: import("./shell-tools.js").PreCardPowerShellParse;
  runningPowerShellParse?: import("./shell-tools.js").RunningPowerShellParse;
  verifiedShellCommand?: import("../permissions/verified-shell-command.js").VerifiedShellCommand;
  hostShellRequiresExplicitApproval: boolean;
  invocationRuntimeAllowedDirectories: string[];
  answeredRoots: ReadonlySet<string>;
  supportsA2AParentDelivery: boolean | undefined;
  spawnDepth: number | undefined;
  stageSubAgents: true | undefined;
  memoryIncludeUnscoped: boolean | undefined;
  turnMessageId: string | undefined;
  memoryWriteTainted: boolean | undefined;
  memoryExternalToolResult: true | undefined;
  earlierOutsideContent: ExecuteOptions["earlierOutsideContent"];
  a2aCausalContext: A2AAgentCausalContext | undefined;
  toolResultChunkReader: ExecuteOptions["toolResultChunkReader"];
  checkToolResult: ExecuteOptions["checkToolResult"];
  /** Without the switch-off of the called extension: a result that is back is still checked to the end. */
  turnAbortSignal: AbortSignal | undefined;
  toolResultTokenCap: ExecuteOptions["toolResultTokenCap"];
  toolOutputCaptureFactory?: ExecuteOptions["toolOutputCaptureFactory"];
  executionCwd: string;
  evaluationContext: PermissionEvaluationContext;
  approvalCacheKey: string | undefined;
  approvalPurpose: ApprovalPurposeSuggestion | undefined;
  targetFilePaths: string[];
  sensitivePathPattern: string | null;
  invocationAllowedScope: { directories: string[] };
  commandRoute: CommandRoute | undefined;
  hostShellExecutionPlanAudit: HostShellExecutionPlanAuditProjection | undefined;
  approvalReasonPrefix: string | undefined;
  overlayTriggerOrigin?: string | null;
  stepBasePermissionContext: ToolPermissionContext;
  parentEffectLedger: EffectLedger | undefined;
  effectLedger: EffectLedger;
  targetFilePath: string | undefined;
  linkedTargets: readonly LinkedApprovalTarget[];
  preResult: Awaited<ReturnType<HookRunner["runPreHooks"]>>;
  scriptPre: Awaited<ReturnType<typeof runScriptHook>>;
  resolvedPluginOperation: ResolvedPluginOperation | undefined;
  pluginOperationPrincipal: PluginOperationPrincipal | undefined;
  pluginAuthLifecycle: HostPluginAuthLifecycle | undefined;
}

export async function executeAuthorizedToolInvocation(
  context: ExecutionStageContext,
): Promise<ToolResult> {
  const {
    services,
    tool,
    toolUse,
    source,
    trust,
    invocationCategory,
    blockReadsOutsideWorkingDirectories,
    shellAnalysisLimitAdmitted,
    finalInput,
    sessionId,
    invocationPermissionContext,
    rationaleResumeContext,
    returnRationaleResumeBlock,
    startTime,
    callbacks,
    meta,
    auditCurrentToolCall,
    auditCancelledToolCall,
    currentAuditMetadata,
    withHostShellExecutionPlan,
    humanApproved: initialHumanApproved,
    abortSignal,
    hostShellExecutionPermitBinding,
    answerUses,
    processCwd,
    hostShellAnswer,
    hostShellAllowRuleDecision,
    hostShellExecutionPlan,
    executionRouteGrant,
    finalizeExecutionRouteGrant,
    hostTerminalRoute,
    preparedShellInvocation,
    preCardPowerShellParse,
    runningPowerShellParse,
    verifiedShellCommand,
    hostShellRequiresExplicitApproval,
    invocationRuntimeAllowedDirectories,
    answeredRoots,
    supportsA2AParentDelivery,
    spawnDepth,
    stageSubAgents,
    memoryIncludeUnscoped,
    turnMessageId,
    memoryWriteTainted,
    memoryExternalToolResult,
    earlierOutsideContent,
    a2aCausalContext,
    toolResultChunkReader,
    checkToolResult,
    turnAbortSignal,
    toolResultTokenCap: requestedToolResultTokenCap,
    toolOutputCaptureFactory,
    executionCwd,
    evaluationContext,
    approvalCacheKey,
    approvalPurpose,
    sensitivePathPattern,
    invocationAllowedScope,
    hostShellExecutionPlanAudit,
    commandRoute,
    approvalReasonPrefix,
    overlayTriggerOrigin,
    stepBasePermissionContext,
    parentEffectLedger,
    effectLedger,
    targetFilePath,
    linkedTargets,
    preResult,
    resolvedPluginOperation,
    pluginOperationPrincipal,
    pluginAuthLifecycle,
  } = context;
  // No model round named a window: the smallest cap, which fits every window.
  const resultTokenCap = assertToolResultTokenCap(requestedToolResultTokenCap ?? MIN_TOOL_RESULT_TOKENS);
  let sandboxBlock: SandboxBlock | undefined;
  let shellExecutableRefused = false;
  // Execution without an authorization result is a broken contract, never an allow; the admission writes the host's row.
  if (context.permissionResult === undefined) throw new Error("Handler admission is missing its authorization result");
  let permissionResult: PermissionCheckResult = context.permissionResult;
  // An answer admits only the action it settled; a substituted one stops here, before any effect.
  if (permissionResult.provenance.kind === "answered") {
    answeredRecordForAction(permissionResult.provenance, permissionResult.decision === "deny" ? "deny" : "allow", toolUse.name, toolUse.id);
  }
  const cardAction = toolUseAction(toolUse.id);
  let humanApproved = standingAnswerFor(initialHumanApproved, cardAction);
  if (!("humanApproved" in context) || initialHumanApproved !== undefined && humanApproved === undefined) {
    throw new Error("Handler admission is missing human approval provenance");
  }
  const typedAddressesHold = typedAddressesHoldIn(invocationPermissionContext);
  let approvedPolicyEpoch = context.approvedPolicyEpoch;
  const approvalMemory = invocationPermissionContext.approvalMemory;
  let terminalWriteAuthority: HostTerminalWriteAuthority | undefined;
  let terminalWriteRefused = false;
  let terminalReapproval: { generation: number; policyEpoch: string } | undefined;
  let terminalWriteAnswer: StandingAnswer | undefined;
  const issueTerminalWriteAuthority = (): void => {
    const manager = services.permissionManager;
    const check = context.checkCurrentHostTerminalPermission;
    if (!hostTerminalRoute || !manager || !check || permissionResult?.decision !== "allow") return;
    // One standing answer is spent on one authority; a later admission under the same answer checks that authority again.
    if (humanApproved !== undefined && humanApproved === terminalWriteAnswer && terminalWriteAuthority !== undefined) {
      const refusal = terminalWriteAuthority.refusal();
      if (refusal !== undefined) throw new Error(refusal);
      return;
    }
    terminalWriteAnswer = humanApproved;
    terminalWriteAuthority = issueHostTerminalWriteAuthority({
      manager, check, settled: permissionResult,
      answer: humanApproved, action: cardAction,
      reviewed: permissionResult.pipelineRequest?.userOwnedSurface?.choice === "auto" && permissionResult.reviewer?.verdict !== undefined &&
        (permissionResult.reasonCode === "user-owned-surface-reviewed" || permissionResult.reasonCode === EXACT_HOST_RULE_REASON_CODE),
      decidedBackend: hostTerminalRoute.decidedBackend, backendIdentity: hostTerminalRoute.backendIdentity,
    });
  };
  let permissionRecheckResult = context.permissionRecheckResult;
  assertIssuedConversationShellRoute(hostShellExecutionPlan);


  // ── Step 5: Rate Limit (trust별) ────────────────
  const rateResult = services.rateLimiter.check(toolUse.name, trust);
  if (!rateResult.allowed) {
    if (rationaleResumeContext) {
      return returnRationaleResumeBlock(
        "rate limit denied the sealed action",
        finalInput,
        permissionResult,
      );
    }
    const msg = t("be_executor.rateLimitExceeded", { name: toolUse.name, trust });
    const durationMs = Date.now() - startTime;
    emitToolStart(callbacks, toolUse.name, finalInput, meta);
    callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
    await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, permissionResult, 0, invocationPermissionContext, invocationCategory, executionCwd);
    return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, durationMs });
  }

  const operationExecutionDomain =
    resolvedPluginOperation && pluginOperationPrincipal
      ? pluginOperationExecutionDomain(
          pluginOperationPrincipal,
          toolUse.name,
          resolvedPluginOperation.operation,
          services.toolRegistry.listAll(),
        )
      : undefined;
  let operationExecutionLease:
    | Awaited<ReturnType<
        typeof services.pluginOperationGrants.acquireExecutionLease
      >>
    | undefined;
  try {
    operationExecutionLease =
      resolvedPluginOperation &&
      pluginOperationPrincipal &&
      operationExecutionDomain
        ? await services.pluginOperationGrants.acquireExecutionLease(
            operationExecutionDomain,
            pluginOperationPrincipal,
            abortSignal,
          )
        : undefined;
  } catch (error) {
    if (error instanceof PluginOperationExecutionLeaseAbortedError) {
      return withHostShellExecutionPlan(await returnUserAbort({
        input: finalInput,
        toolUse,
        meta,
        callbacks,
        source,
        trust,
        invocationCategory,
        sessionId,
        permissionContext: invocationPermissionContext,
        executionCwd,
        startTime,
        auditWriter: services.auditWriter,
        abortSignal,
        audit: currentAuditMetadata(),
        terminal: services.invocationTerminal,
      }));
    }
    const msg = errorMessage(error);
    if (rationaleResumeContext) {
      return returnRationaleResumeBlock(
        `governed operation admission failed: ${msg}`,
        finalInput,
        permissionResult,
      );
    }
    const durationMs = Date.now() - startTime;
    emitToolStart(callbacks, toolUse.name, finalInput, meta);
    callbacks?.onToolEnd?.(
      toolUse.name,
      msg,
      true,
      meta,
      undefined,
      durationMs,
    );
    await auditCurrentToolCall(
      sessionId,
      toolUse.name,
      source,
      trust,
      finalInput,
      msg,
      true,
      startTime,
      refusal(msg, RULE_PROVENANCE),
      rateResult.remaining,
      invocationPermissionContext,
      invocationCategory,
      executionCwd,
      undefined,
      "error",
    );
    return withHostShellExecutionPlan({
      tool_use_id: toolUse.id,
      content: msg,
      is_error: true,
      durationMs,
    });
  }
  const canonicalBrowser = isCanonicalBrowserTool(tool);
  const runTrust = canonicalBrowser && tool.name === BROWSER_TOOL.execute
    ? new RunTrustCell(invocationPermissionContext.trustOrigin)
    : undefined;
  const withRunTrust = (result: ToolResult): ToolResult =>
    runTrust && runTrust.current !== invocationPermissionContext.trustOrigin
      ? runTrust.markResult(result, context.originalToolUse)
      : result;
  let content: string;
  let isError = false;
  let handlerRefused = false;
  let uiPayload: import("../mcp/types.js").McpUiPayload | undefined;
  let rawResult: unknown;
  let preflightRefusal: string | undefined;
  let onlyFileReads = false;
  let image: ToolResultImage | undefined;
  let effectUnanswered: PermissionCheckResult | undefined;
  let effectNoApprover = false;
  let effectAskRuleDenial: PermissionCheckResult | undefined;
  let effectApprovalRefusal: EffectApprovalRefusal | undefined;
  let latePermissionHookChain: import("./pipeline/permission-decision.js").HookResult[] | undefined;
  let handlerAdmissionBlocked = true;
  let outputArtifact: ToolOutputArtifactInfo | undefined;
  let ownedOutputCapture: ToolOutputCapture | undefined;
  let outputArtifactDelivered = false;
  let terminationReason: ToolAuditTerminationReason = "ok";
  let consumedPluginOperationGrantId: string | undefined;
  let deferredOperationSettlement: Promise<unknown> | undefined;
  let indeterminateSettlementTracked = false;
  let interruptionReason: "ceiling" | "user-abort" | undefined;
  let settledToolDetail: SettledToolDetail | undefined;
  /** The host refused an effect of the call, so its text is the host's own. */
  let isRefusalText = false;
  let holdOperationLeaseForFinalBoundary = false;
  let pluginAuthLifecycleSettled = false;
  const completePluginAuthSuccess = (result: unknown): void => {
    if (!pluginAuthLifecycle || pluginAuthLifecycleSettled) return;
    pluginAuthLifecycleSettled = true;
    pluginAuthLifecycle.completeSuccess(result);
  };
  const completePluginAuthFailure = (reason: unknown): void => {
    if (!pluginAuthLifecycle || pluginAuthLifecycleSettled) return;
    pluginAuthLifecycleSettled = true;
    pluginAuthLifecycle.completeFailure(reason);
  };
  const releaseOperationLeaseAfterFinalBoundary = (): void => {
    if (!holdOperationLeaseForFinalBoundary) return;
    holdOperationLeaseForFinalBoundary = false;
    operationExecutionLease?.release();
  };
  let pendingReadReceipt:
    | {
        principal: PluginOperationPrincipal;
        readTool: string;
        readOperation: string;
        domainKey: string;
      }
    | undefined;
  let postFeedback: string | undefined;
  let scriptPost: Awaited<ReturnType<typeof runScriptHook>> = {
    decision: "allow",
    reason: "post hooks not run",
    results: [],
  };
  try {
    if (
      resolvedPluginOperation?.rule.kind === "read" &&
      pluginOperationPrincipal &&
      operationExecutionDomain
    ) {
      services.pluginOperationGrants.beginRead({
        ...pluginOperationPrincipal,
        readTool: toolUse.name,
        readOperation: resolvedPluginOperation.operation,
      }, operationExecutionDomain);
    }
    if (rationaleResumeContext) {
      if (!rationaleResumeContext.authorized) {
        return returnRationaleResumeBlock(
          "rationale resume authorization was lost before invocation start",
          finalInput,
          permissionResult,
        );
      }
      const started = await startRationaleResume(rationaleResumeContext.authorized, services.invocationTerminal.correlationId);
      if (!started.ok) {
        return returnRationaleResumeBlock(
          started.reason,
          finalInput,
          permissionResult,
        );
      }
      rationaleResumeContext.started = started.value;
    }

    if (
      resolvedPluginOperation?.rule.kind === "write" &&
      pluginOperationPrincipal
    ) {
      const readRequirement = resolvedPluginOperation.rule.requiresRead;
      const grantContext = invocationPermissionContext.pluginOperation;
      const consumed = grantContext?.appGrantRequired === true
        ? services.pluginOperationGrants.consume(
            grantContext.grantToken,
            {
              ...pluginOperationPrincipal,
              toolName: toolUse.name,
              operation: resolvedPluginOperation.operation,
              intentHash: resolvedPluginOperation.intentHash,
              requiresRead: readRequirement !== undefined,
            },
            operationExecutionDomain!,
          )
        : readRequirement
          ? services.pluginOperationGrants.consumeRequiredRead(
              pluginOperationPrincipal,
              {
                readTool: readRequirement.tool,
                readOperations: readRequirement.operations,
                maxAgeMs: readRequirement.maxAgeMs,
              },
              operationExecutionDomain!,
            )
          : { ok: true as const };
      const consumedGrantId =
        "grantId" in consumed && typeof consumed.grantId === "string"
          ? consumed.grantId
          : undefined;
      if (consumed.ok) consumedPluginOperationGrantId = consumedGrantId;
      let grantAuditError: unknown;
      try {
        const commonGrantAudit = {
          ts: new Date().toISOString(),
          auditId: randomUUID(),
          tool: toolUse.name,
          source,
          category: invocationCategory,
          // A plugin operation grant is policy the principal holds; no person answered here.
          trustOrigin: provenanceTrustOrigin(RULE_PROVENANCE, consumed.ok ? "allow" : "deny", invocationPermissionContext.trustOrigin),
          pluginOperation: {
            pluginId: pluginOperationPrincipal.ownerPluginId,
            operation: resolvedPluginOperation.operation,
            outcome: consumed.ok ? "consumed" : "rejected",
            ...(consumedGrantId ? { grantId: consumedGrantId } : {}),
          },
        } as const;
        if (consumed.ok) {
          await appendToolInvocationAudit({
            ...commonGrantAudit,
            decision: "allow",
            });
        } else {
          await appendToolInvocationAudit({
            ...commonGrantAudit,
            decision: "deny",
            denyReasons: [{
              reason: consumed.reason,
              source: "plugin-operation-grant",
            }],
          });
        }
      } catch (error) {
        grantAuditError = error;
      }
      if (!consumed.ok || grantAuditError !== undefined) {
        const reason = consumed.ok
          ? `permission audit chain failed: ${errorMessage(grantAuditError)}`
          : consumed.reason;
        const msg = `Plugin operation denied: ${reason}`;
        const durationMs = Date.now() - startTime;
        const denied = refusal(reason, grantAuditError === undefined ? RULE_PROVENANCE : HOST_PROVENANCE);
        callbacks?.onToolEnd?.(
          toolUse.name,
          msg,
          true,
          meta,
          undefined,
          durationMs,
        );
        await auditCurrentToolCall(
          sessionId,
          toolUse.name,
          source,
          trust,
          finalInput,
          msg,
          true,
          startTime,
          denied,
          rateResult.remaining,
          invocationPermissionContext,
          invocationCategory,
          executionCwd,
        );
        return withHostShellExecutionPlan({
          tool_use_id: toolUse.id,
          content: msg,
          is_error: true,
          durationMs,
        });
      }
    }

    emitToolStart(callbacks, toolUse.name, finalInput, meta);

    // ── Step 6: Execute ─────────────────────────────
  // Mint only after all permission, hook, rate-limit, and audit gates passed.
  // The permit is private host state, binds this exact final shell action,
  // and is consumed once by the plain explicit-host / Plan-B spawn path. Its
  // authority is either the user's allow-once receipt or, for an explicit host
  // request only, the matching exact allow-rule decision (owner 2026-10-25, unsandboxed shell exact-rule requirement).
  // On Windows a permit-bearing Bash/PowerShell launch also runs in a job tied to a held cwd chain and is refused or
  // fails on identity change or hold loss; nothing is checked inside the child (holdHostShellSpawnDirectory).
  const attendedHostDecision = permissionResult?.pipelineRequest?.shell?.ordinaryHost === true &&
    permissionResult.pipelineRequest.headless === false;
  const assertShellAttendance = (): void => {
    if (attendedHostDecision && invocationPermissionContext.headless) throw new Error("The approval recipient disconnected before host execution.");
  };
  const requireSavedHeadlessRule = permissionResult?.reasonCode === HEADLESS_HOST_RULE_REASON_CODE;
  const verifiedHostRead = permissionResult?.pipelineRequest?.shell?.verifiedHostRead === true;
  const requiresShellPermit = () => verifiedHostRead || requireSavedHeadlessRule || hostShellRequiresExplicitApproval ||
    (processCwd !== undefined && "directory" in processCwd && processCwd.directory.held);
  const hostShellExecutionPermit =
    requiresShellPermit() &&
    hostShellExecutionPlan !== undefined &&
    hostShellExecutionPermitBinding !== undefined
      ? mintHostShellExecutionPermit({
          plan: hostShellExecutionPlan,
          answer: hostShellAnswer,
          allowRuleDecision: hostShellAllowRuleDecision, requireSavedHeadlessRule,
          floorSessionDecision: permissionResult,
          permissionManager: services.permissionManager,
          binding: hostShellExecutionPermitBinding,
        })
      : undefined;
  if (
    requiresShellPermit() &&
    hostShellExecutionPermit === undefined
  ) {
    const denied = requireSavedHeadlessRule ? headlessHostRuleRefusal(new HeadlessHostRuleRequiredError())
      : refusal(`Shell execution blocked: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`, RULE_PROVENANCE);
    const msg = denied.reason;
    if (requireSavedHeadlessRule) meta.hostDenial = HEADLESS_HOST_RULE_REQUIRED_CODE;
    const durationMs = Date.now() - startTime;
    callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
    await auditCurrentToolCall(
      sessionId,
      toolUse.name,
      source,
      trust,
      finalInput,
      msg,
      true,
      startTime,
      denied,
      rateResult.remaining,
      invocationPermissionContext,
      invocationCategory,
      executionCwd,
    );
    return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, ...(requireSavedHeadlessRule && { hostRefused: true }), durationMs });
  }

  const captureOutput = source === "builtin" && hostShellExecutionPlan && toolOutputCaptureFactory
    ? () => {
        const capture = toolOutputCaptureFactory(toolUse.id);
        ownedOutputCapture = capture;
        let shellTaskOwnsCapture = false;
        return {
          captureId: capture.captureId,
          abandon: capture.abandon,
          read: capture.read,
          retainForShellTask: () => {
            capture.retainForShellTask?.();
            shellTaskOwnsCapture = true;
            if (ownedOutputCapture === capture) ownedOutputCapture = undefined;
          },
          append: (chunk: Uint8Array) => capture.append(chunk),
          waitForDrain: () => capture.waitForDrain(),
          finish: async (interrupted?: boolean, sourceTruncated?: boolean) => {
            const info = await (sourceTruncated ? capture.finish(interrupted, true) : capture.finish(interrupted));
            if (!shellTaskOwnsCapture) outputArtifact = info;
            return info;
          },
        };
      }
    : undefined;
  // Live shell output reaches the renderer through the same DLP masker as the
  // final display result (Step 7b), credentials included when PII redaction is
  // off, and nothing is delivered before it is masked.
  const onToolOutput = callbacks?.onToolOutput;
  const liveOutputPii = isPiiRedactionEnabled();
  const liveOutputRelay = source === "builtin" && hostShellExecutionPlan && onToolOutput
    ? createMaskedProgressRelay(
        (text) => onToolOutput(toolUse.name, text, meta),
        (text) => maskSensitiveData(text, { pii: liveOutputPii }).masked,
      )
    : undefined;
  // Undefined for a builtin, and for a plugin whose data root is not the
  // host's real directory — a replaced root grants nothing.
  const ownerPluginSandboxRoot = tool.pluginId ? resolveOwnerPluginSandboxRoot(tool.pluginId) : undefined;
  const browserApprovalRejected = () => {
    const reason = t("be_executor.approvalHostRejectedReason");
    return new BrowserApprovalError(
      t("be_executor.approvalRejectedByHost", { name: tool.name, reason }),
      refusal("approval rejected by host", HOST_PROVENANCE),
    );
  };
  // Set when the user's Stop lands while a site or destination card is open (from its request until its answer is
  // admitted): the call ends at that card, so its row is the Stop's cancellation, not the admission's allow. For a
  // browser_execute step the Stop is its dispatcher's signal; a script failure that ends only the step keeps the allow.
  let browserCardAborted = false;
  const openBrowserCards = new Set<ApprovalRequestInput>();
  const userStopSignal = context.browserCallerAbortSignal ?? abortSignal;
  const markBrowserCardAbort = (): void => { if (userStopSignal?.aborted) browserCardAborted = true; };
  const openBrowserCard = (opened: ApprovalRequestInput[], request: ApprovalRequestInput): void => {
    // A call already stopped opens no card: its row is settled, and the card would only log a stray cancellation.
    abortSignal?.throwIfAborted();
    if (openBrowserCards.size === 0) abortSignal?.addEventListener("abort", markBrowserCardAbort, { once: true });
    openBrowserCards.add(request);
    opened.push(request);
  };
  const closeBrowserCard = (request: ApprovalRequestInput): void => {
    if (openBrowserCards.delete(request) && openBrowserCards.size === 0) abortSignal?.removeEventListener("abort", markBrowserCardAbort);
  };
  const admitBrowserApproval = (decision: ApprovalDecision, request: ApprovalRequestInput): void => {
    closeBrowserCard(request);
    try {
      admitApprovalAnswer(decision, { requestId: request.id, toolName: request.toolName, toolUseId: request.invocationToolUseId });
    } catch (error) {
      if (error instanceof ApprovalReceiptError) throw browserApprovalRejected();
      throw error;
    }
    const failure = approvalFailureOutcome(decision, tool.name);
    if (failure !== null) {
      const cancelled = isHostApprovalCancelledDecision(decision);
      // A card its control lifetime cancelled, such as by the user's takeover, reports why that lifetime ended.
      // The reason is the registry's host text, which safely() already returns as is for the same aborts after approval.
      const ended = cancelled && request.abortSignal?.aborted && !abortSignal?.aborted ? request.abortSignal.reason : undefined;
      throw new BrowserApprovalError(ended instanceof Error ? ended.message : failure.content, failure.permission, cancelled);
    }
    if (decision.choice.startsWith("deny")) {
      throw new BrowserApprovalError(t("be_executor.approvalDeniedByUser", { name: tool.name }),
        refusal("user denied approval request", answeredApprovalProvenance(decision)));
    }
    if (decision.choice !== "allow-once" || isHostApprovalRejectedDecision(decision)) throw browserApprovalRejected();
  };
  const addressRule = async (host: string): Promise<"allow" | "refuse" | undefined> => {
    const rules = await services.permissionManager?.checkNetworkRules(`https://${host}/`, executionCwd);
    return rules === undefined ? undefined : rules.decision === "allow" && !rules.admissionDenial && !rules.floor ? "allow"
      : rules.decision !== undefined || rules.admissionDenial || rules.floor ? "refuse" : undefined;
  };
  const executionContext: ToolExecutionContext = {
    cwd: executionCwd,
    ...(tool.source === "builtin" && tool.name === "agent_spawn" && invocationPermissionContext.conversationAnswers && !sessionAuthorityWithheld(sessionId)
      ? { conversationAnswers: invocationPermissionContext.conversationAnswers } : {}),
    ...(invocationPermissionContext.newRepositories?.controls.length ? { newRepositories: invocationPermissionContext.newRepositories.controls } : {}),
    ...(invocationPermissionContext.unattendedGit?.line ? { unattendedGit: { line: invocationPermissionContext.unattendedGit.line, runBegan: invocationPermissionContext.unattendedGit.runBegan, addressRule } } : {}),
    ...(canonicalBrowser ? {
      authorizeBrowserSite: async (url: string, lifecycleSignal?: AbortSignal): Promise<void> => {
        const openedCards: ApprovalRequestInput[] = [];
        try {
          const unattended = unattendedApprovalDenial();
          if (unattended) throw markHostRefusal(new Error(unattended));
          const siteSignal = AbortSignal.any([...(abortSignal ? [abortSignal] : []), ...(lifecycleSignal ? [lifecycleSignal] : [])]);
          const manager = services.permissionManager;
          const recipient = services.approvalGate;
          const origin = browserOrigin(url);
          if (!sessionId || origin === null || !validateExternalUrl(url).ok) throw new Error(NO_APPROVER_MESSAGE);
          if (!manager || !recipient || nobodyToAsk(invocationPermissionContext)) {
            throw new BrowserApprovalError(NO_APPROVER_MESSAGE, refusal(NO_APPROVER_MESSAGE, HOST_PROVENANCE));
          }
          siteSignal.throwIfAborted();
          if (!await refreshRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)) throw new Error("remote-controller-revoked");
          const gate: Pick<ApprovalPort, "requestAndWait"> = recipient;
          const rules = await manager.checkNetworkRules(url, executionCwd, false);
          if (rules.admissionDenial || rules.decision === "deny") throw new Error(rules.admissionDenial ?? "Browser destination denied");
          let destinationEpochs = rules.answerEpochs;
          const recheckDestination = async () => {
            const now = await manager.checkNetworkRules(url, executionCwd, false);
            const eligible = !now.admissionDenial && now.decision !== "deny"
              && (now.decision !== "ask" || rules.decision === "ask") && (!now.exfiltration || Boolean(rules.exfiltration));
            if (!eligible) return { decision: "deny" } as const;
            destinationEpochs = now.answerEpochs;
            return { decision: "allow" } as const;
          };
          const screened = screenEgressRequest({ url, allowPrivateNetwork: false });
          if (rules.decision === "ask" || (rules.exfiltration || screened.outcome === "screened") && !(humanApproved && url === finalInput.url)) {
            const actionOpened = destinationEpochs;
            const actionRequest = {
              id: randomUUID(), category: "tool", toolName: tool.name, source: "builtin", toolCategory: "network", args: { url },
              reason: rules.decision === "ask" ? "A destination rule requires approval for this navigation." : "This navigation carries an exfiltration signal and requires human consent.",
              reasonCode: rules.decision === "ask" ? "destination-rule-ask" : "exfiltration-guardrail", createdAt: Date.now(), sessionId, abortSignal: siteSignal,
              remoteControllerAuthority: invocationPermissionContext.remoteControllerAuthority, forceExplicit: true,
              durableApprovalRecordAllowed: false, allowedChoices: ["allow-once", "deny-once"], invocationToolUseId: toolUse.id,
            } satisfies ApprovalRequestInput;
            if (rules.decision === "ask") bindDestinationRuleAskDisplay(actionRequest, recipient);
            openBrowserCard(openedCards, actionRequest);
            const actionDecision = await gate.requestAndWait(actionRequest);
            admitBrowserApproval(actionDecision, actionRequest);
            siteSignal.throwIfAborted();
            if (!await refreshRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId) || !await personAnswerStands(manager, actionOpened, true, recheckDestination)) throw new Error("Browser navigation authority changed");
          }
          if (manager.browserSites.allows(sessionId, url)) {
            siteSignal.throwIfAborted();
            if (!await refreshRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId) || !await personAnswerStands(manager, destinationEpochs, true, recheckDestination) || !isRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)) throw new Error("Browser navigation authority changed");
            return;
          }
          const siteOpened = destinationEpochs;
          const siteRequest = {
            id: randomUUID(), category: "tool", toolName: tool.name, source: "builtin", toolCategory: "network",
            browserSite: origin, toolUseId: toolUse.id, invocationToolUseId: toolUse.id, args: { url }, reason: "Opening this site requires session consent.", createdAt: Date.now(),
            sessionId, abortSignal: siteSignal, remoteControllerAuthority: invocationPermissionContext.remoteControllerAuthority,
            forceExplicit: true, durableApprovalRecordAllowed: false, allowedChoices: ["allow-once", "deny-once"],
          } satisfies ApprovalRequestInput;
          openBrowserCard(openedCards, siteRequest);
          const siteDecision = await gate.requestAndWait(siteRequest);
          admitBrowserApproval(siteDecision, siteRequest);
          siteSignal.throwIfAborted();
          if (!await refreshRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)) throw new Error("remote-controller-revoked");
          if (!await personAnswerStands(manager, siteOpened, true, recheckDestination) || !isRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)) throw new Error("Permission policy changed during site approval");
          const choice = recipient.consumeBrowserSiteChoice(siteDecision, sessionId, origin);
          if (choice === undefined) throw browserApprovalRejected();
          siteSignal.throwIfAborted();
          manager.browserSites.allow(sessionId, url, choice);
        } finally {
          // A card whose wait threw never reached its admission; it is not open any more.
          for (const card of openedCards) closeBrowserCard(card);
        }
      },
      hasExactBrowserSiteGrant: (url: string) => Boolean(sessionId && services.permissionManager?.browserSites.hasExactOriginGrant(sessionId, url)),
      onBrowserSiteRevoked: (targetUrl: string, listener: () => void) => {
        const manager = services.permissionManager;
        const targetOrigin = browserOrigin(targetUrl) ?? targetUrl;
        if (!sessionId || !manager) return () => {};
        return manager.browserSites.onRevoked((revokedSession, revokedOrigin) => {
          if (revokedSession !== sessionId) return;
          if (revokedOrigin === "*" || revokedOrigin === targetOrigin) listener();
        });
      },
      ...(runTrust ? (() => {
        let stepIndex = 0;
        const stepCallbacks = callbacks
          ? {
              ...(callbacks.onPermissionReview ? { onPermissionReview: callbacks.onPermissionReview } : {}),
              ...(callbacks.onToolOutput ? { onToolOutput: callbacks.onToolOutput } : {}),
            }
          : undefined;
        const replaySubInvocation = async (
          id: string,
          stepToolName: BrowserToolName,
          stepInput: Record<string, unknown>,
          stepLifecycleSignal: AbortSignal | undefined,
          browserAction: Tool,
          onActing: (() => void) | undefined,
          onRefused: (() => void) | undefined,
        ) => {
          let refusalHeard = false;
          const stepSignal = AbortSignal.any([
            ...(abortSignal ? [abortSignal] : []),
            ...(stepLifecycleSignal ? [stepLifecycleSignal] : []),
          ]);
          const stepResult = await runTrust.replay(
            { id, name: stepToolName, input: stepInput },
            {
              ...(stepCallbacks ? { callbacks: stepCallbacks } : {}),
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(overlayTriggerOrigin === undefined ? {} : { overlayTriggerOrigin }),
              ...(spawnDepth === undefined ? {} : { spawnDepth }),
              ...(stageSubAgents === undefined ? {} : { stageSubAgents }),
              ...(memoryIncludeUnscoped === undefined ? {} : { memoryIncludeUnscoped }),
              ...(turnMessageId === undefined ? {} : { turnMessageId }),
              ...(memoryWriteTainted === undefined ? {} : { memoryWriteTainted }),
              ...(memoryExternalToolResult === undefined ? {} : { memoryExternalToolResult }),
              ...(earlierOutsideContent === undefined ? {} : { earlierOutsideContent }),
              ...(supportsA2AParentDelivery === undefined ? {} : { supportsA2AParentDelivery }),
              ...(approvalReasonPrefix === undefined ? {} : { approvalReasonPrefix }),
              abortSignal: stepSignal,
              browserAction,
              ...(onActing ? { onBrowserActionActing: onActing } : {}),
              ...(abortSignal ? { browserCallerAbortSignal: abortSignal } : {}),
              // Several stages may each see the same refusal; the run hears it once.
              ...(onRefused ? { onBrowserActionRefused: () => { if (refusalHeard) return; refusalHeard = true; onRefused(); } } : {}),
              ...(a2aCausalContext === undefined ? {} : { a2aCausalContext }),
              ...(toolResultChunkReader === undefined ? {} : { toolResultChunkReader }),
              toolResultTokenCap: resultTokenCap,
              ...(toolOutputCaptureFactory === undefined ? {} : { toolOutputCaptureFactory }),
              executionCwd,
              permissionContext: stepBasePermissionContext,
            },
            services.executeReplay,
          );
          return {
            content: stepResult.content,
            isError: stepResult.is_error === true,
            ...(stepResult.hostRefused ? { hostRefused: true as const } : {}),
            ...(stepResult.image ? { image: stepResult.image } : {}),
          };
        };
        return {
          runBrowserCodeCall: async (name: BrowserToolName, input: Record<string, unknown>, signal?: AbortSignal, onActing?: () => void, onRefused?: () => void) => {
            // The browser action API: the action tool behind this execute tool, bound by object for the pipeline.
            const action = browserActionToolOf(tool, name);
            if (!action) {
              throw new Error(`Tool ${name} is not allowed inside browser_execute`);
            }
            // A sub-agent scope that names browser actions refuses every other action; the refusal ends the run.
            if (!services.toolRegistry.allowsBrowserAction(name)) {
              const method = Object.entries(BROWSER_CODE_METHODS).find(([, action]) => action === name)?.[0];
              if (!method) throw new Error(`Browser action ${name} has no browser method`);
              return { content: t("be_browserTools.actionOutOfScope", { method }), isError: true, hostRefused: true as const };
            }
            return replaySubInvocation(`${toolUse.id}:code:${stepIndex++}`, name, input, signal, action, onActing, onRefused);
          },
        };
      })() : {}),
    } : {}),
    ...(isCanonicalBrowserFetchTool(tool) && services.permissionManager ? {
      checkBrowserFetchTarget: async (url: URL, signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        const permissionManager = services.permissionManager;
        if (!permissionManager) {
          throw new Error("Permission manager unavailable for browser fetch");
        }
        const egress = screenEgressRequest({ url: url.href, allowPrivateNetwork: false });
        if (egress.outcome === "screened") {
          throw new Error(`Browser fetch blocked by egress screen (${egress.signal})`);
        }
        const rules = await permissionManager.checkNetworkRules(url.href, executionCwd, false);
        signal?.throwIfAborted();
        if (rules.admissionDenial) throw new Error(rules.admissionDenial);
        if (rules.decision === "deny") throw new Error("Network destination requires a new permission decision");
      },
    } : {}),
    ...(isCanonicalWebFetchTool(tool) && services.permissionManager && typeof finalInput.url === "string" ? {
      isTypedOwnAddress: (url: URL): boolean => isTypedOwnAddressUrl(sessionId, url),
      authorizeNetworkTarget: (() => {
        const initialUrl = new URL(finalInput.url as string);
        // The authorization stage decided this exact initial request.
        // Redirects retain destination and credential checks below.
        const hasPerCallApproval = humanApproved || (permissionResult?.decision === "allow" && permissionResult.reasonCode !== "allow-mode");
        let scopedFetch = false;
        let first = true;
        return async (url: URL, signal?: AbortSignal): Promise<void> => {
          signal?.throwIfAborted();
          const rules = await services.permissionManager!.checkNetworkRules(url.href, executionCwd, finalInput.allowPrivateNetwork === true);
          signal?.throwIfAborted();
          if (rules.admissionDenial) throw new Error(rules.admissionDenial);
          const initial = first && url.href === initialUrl.href;
          first = false;
          if (initial && (rules.decision === "allow" || rules.decision === "ask")) scopedFetch = true;
          if (rules.decision === "deny") throw new Error("Network destination requires a new permission decision");
          if (!initial && rules.decision !== "ask" && typedAddressesHold && isTypedOwnAddressUrl(sessionId, url)) return;
          // The pipeline already authorized these exact initial arguments.
          if (initial) return;
          const approvedOrigin = hasPerCallApproval && url.origin === initialUrl.origin;
          // One approval covers ordinary redirects within that origin;
          // destination restrictions still apply per hop.
          if ((rules.decision === "ask" && !approvedOrigin)
            || ((scopedFetch || hasPerCallApproval) && !initial && rules.decision !== "allow" && !approvedOrigin)) {
            throw new Error("Network destination requires a new permission decision");
          }
        };
      })(),
    } : {}),
    extraAllowedDirectories: [...new Set(invocationRuntimeAllowedDirectories)],
    ...(answeredRoots.size > 0 ? { answeredRoots } : {}),
    blockReadsOutsideWorkingDirectories,
    ...(shellAnalysisLimitAdmitted ? { shellAnalysisLimitAdmitted } : {}),
    headless: invocationPermissionContext.headless === true,
    toolResultTokenCap: resultTokenCap,
    // Owner plugin sandbox root — same derivation the reviewer uses
    // (executor permission path). Plugin-owned tools confine their OS
    // write-jail to `~/.ave/plugins/<pluginId>/data`, the plugin's own
    // writable state, NOT the plugin root: the root holds the bundle the next
    // load imports into the main process. Builtins pass undefined.
    ...(ownerPluginSandboxRoot !== undefined ? { ownerPluginSandboxRoot } : {}),
    ...(hostShellExecutionPlan ? { hostShellExecutionPlan } : {}),
    ...(executionRouteGrant ? { executionRouteGrant } : {}),
    ...(hostTerminalRoute ? { hostTerminalRoute: {
      recheck: hostTerminalRoute.recheck,
      ...(context.hostTerminalRuleVersions && { ruleVersions: context.hostTerminalRuleVersions }),
      refusal: () => {
        if (terminalWriteAuthority === undefined) return HOST_TERMINAL_PERMISSION_CHANGED;
        const refusal = terminalWriteAuthority.refusal();
        if (refusal !== undefined) terminalWriteRefused = true;
        return refusal;
      },
      onLeaseAbandoned: (generation) => {
        const manager = services.permissionManager;
        const check = context.checkCurrentHostTerminalPermission;
        if (!terminalWriteRefused || humanApproved || !context.onHostTerminalWriteRefused || !manager || !check ||
            nobodyToAsk(invocationPermissionContext) || !services.approvalGate ||
            hostTerminalRoute.backendIdentity() !== hostTerminalRoute.decidedBackend) return false;
        const current = check();
        if (current.decision === "deny" || current.pipelineRequest?.userOwnedSurface?.kind !== "host-terminal") return false;
        terminalReapproval = { generation, policyEpoch: manager.getPolicyEpoch() };
        return true;
      },
    } } : {}),
    ...(preparedShellInvocation ? { preparedShellInvocation } : {}),
    ...(preCardPowerShellParse ? { preCardPowerShellParse } : {}),
    ...(runningPowerShellParse ? { runningPowerShellParse } : {}),
    ...(invocationPermissionContext.windowsNativeInvocation ? { windowsNativeInvocation: invocationPermissionContext.windowsNativeInvocation } : {}),
    ...(verifiedShellCommand ? { verifiedShellCommand } : {}),
    ...(verifiedHostRead ? { verifiedHostRead: true as const } : {}),
    ...(hostShellExecutionPermit ? { hostShellExecutionPermit } : {}),
    ...(process.platform === "win32" && hostShellExecutionPlan?.substrate === "mxc"
      ? { windowsContainerShellCwd: hostShellExecutionPermitBinding?.cwdIdentity ?? null } : {}),
    metadata: {
      // Absent when the invocation has no conversation behind it. Tools that
      // need one refuse without it; a placeholder string here would make every
      // one of those guards unreachable and file the work under a synthetic
      // session instead.
      ...(sessionId !== undefined ? { sessionId } : {}),
      spawnDepth: spawnDepth ?? 0,
      ...(stageSubAgents === true ? { stageSubAgents, activePluginIds: invocationPermissionContext.allowedPluginIds } : {}),
      ...(memoryIncludeUnscoped === true ? { memoryIncludeUnscoped: true } : {}),
      ...(turnMessageId !== undefined ? { turnMessageId } : {}),
      // Fail closed: only an explicit false from the turn lets memory tools write.
      memoryWriteTainted: memoryWriteTainted !== false,
      ...(memoryExternalToolResult === true ? { memoryExternalToolResult: true } : {}),
      supportsA2AParentDelivery: supportsA2AParentDelivery === true,
      ...(invocationPermissionContext.approvalSurface
        ? { approvalSurface: invocationPermissionContext.approvalSurface }
        : {}),
      // Tool 자기 호출의 stable id — 렌더러가 inline UI 카드 (sub-agent 등)
      // 를 ToolGroupCard 옆에 join 할 때 키로 사용. agent_spawn 이 emit 하는
      // 라이프사이클 이벤트에 함께 실어 보냄.
      toolUseId: toolUse.id,
      ...(context.scheduleFilesOn ? { scheduleFilesOn: true } : {}),
      ...(captureOutput ? { toolOutputCaptureFactory: captureOutput } : {}),
      ...(liveOutputRelay ? { [TOOL_OUTPUT_PROGRESS_METADATA_KEY]: liveOutputRelay } : {}),
      trustOrigin: invocationPermissionContext.trustOrigin,
      ...(toolResultChunkReader
        ? { [TOOL_RESULT_CHUNK_READER_METADATA_KEY]: toolResultChunkReader }
        : {}),
      // Without the answer the tool takes the text for outside content.
      ...(toolUse.name === "agent_spawn" && tool.source === "builtin" && earlierOutsideContent?.() === false ? { earlierOutsideContent: false } : {}),
      ...(toolUse.name === "agent_send"
        && tool.source === "builtin"
        && spawnDepth === 1
        && sessionId === a2aCausalContext?.recipientChildSessionId
        && isA2AAgentCausalContext(a2aCausalContext)
        ? { [A2A_CAUSAL_CONTEXT_METADATA_KEY]: a2aCausalContext }
        : {}),
    },
    abortSignal,
  };

  // Global ceiling via `runWithCeiling` helper — last-resort cap with a
  // linked AbortController so the underlying tool work actually stops
  // (tools that participate in `executionContext.abortSignal` propagate
  // the cancellation). A builtin that supervises a bounded loop of its own
  // (agent_spawn) sizes its wall clock from the host setting that bounds that
  // loop; a builtin shell invocation follows its own `timeoutSeconds` so an
  // escalated retry is not cut short by the ceiling.
  const effectiveCeilingMs = resolveEffectiveCeilingMs(tool, finalInput);
  const awaitCancellationSettlement =
    source === "builtin" && tool.awaitCancellationSettlement === true;
  let settledTaskError: string | undefined;
  // A host-derived raise is invisible at the call site — it comes from a
  // setting, not from anything in this invocation's input — so record it.
  // (A shell raise needs no separate entry: the `timeoutSeconds` the model
  // asked for is already in this call's audited input.)
  if (
    tool.resolveHostCeilingMs !== undefined
    && effectiveCeilingMs > TOOL_TIMEOUT_POLICY.globalCeilingMs
  ) {
    logPermissionEvent("tool_reclassified", { sessionId: permissionLogId(sessionId ?? "unknown", "session"), tool: permissionLogId(tool.name), source: tool.source });
  }
  // Every allow source reaches this gate. Reviewer-bound requests paused by
  // the breaker require fresh native consent; existing grants keep their scope.
  // Nothing asynchronous may separate this check from the handler call.
  const assertHandlerAdmission = (signal: AbortSignal): void => {
    signal.throwIfAborted();
    if (context.fileTargetSeal) {
      try { context.fileTargetSeal.verify(); }
      catch (error) {
        const key = fileTargetSealFailureKey(error);
        const reason = key === "be_executor.fileTargetUnverified"
          ? "File target locality could not be verified before execution."
          : "File target changed before execution.";
        permissionResult = refusal(reason, RULE_PROVENANCE);
        throw new Error(t(key));
      }
    }
    if (humanApproved && services.permissionManager &&
        approvedPolicyEpoch !== services.permissionManager.getPolicyEpoch()) {
      permissionResult = refusal("Permission policy changed before execution.", RULE_PROVENANCE);
      throw new Error(permissionResult.reason);
    }
    const recheckTarget = permissionRecheckResult ?? permissionResult;
    if (!humanApproved && recheckTarget?.pipelineRequest && services.permissionManager) {
      const refreshed = services.permissionManager.recheckPermission(recheckTarget);
      if (permissionRecheckResult) permissionRecheckResult = refreshed;
      const paused = refreshed.decision === "ask" && refreshed.pipelineRequest?.automationPause !== undefined;
      // A floor session allow is the person's own earlier answer on this floor's card, and an exact saved rule is their saved one, so both still stand.
      const forced = refreshed.forceModal === true || refreshed.pipelineRequest?.floor !== undefined && refreshed.reasonCode !== "floor-session-allow" && refreshed.reasonCode !== EXACT_HOST_RULE_REASON_CODE && refreshed.reasonCode !== GIT_BASH_HOST_RULE_REASON_CODE &&
        refreshed.reasonCode !== SHELL_CONVERSATION_REASON_CODE && refreshed.reasonCode !== IN_PROJECT_READ_ONLY_REASON_CODE &&
        !(refreshed.pipelineRequest.inProjectReadOnly && refreshed.reasonCode === VERIFIED_HOST_READ_REASON_CODE) || refreshed.pipelineRequest?.manualRerun === true;
      if (!permissionRecheckResult || refreshed.decision === "deny" || paused || forced) permissionResult = refreshed;
      if (refreshed.decision === "deny") throw new Error(refreshed.reason);
      if (paused || refreshed.decision === "ask" && (refreshed.pipelineRequest?.floor !== undefined || refreshed.pipelineRequest?.userOwnedSurface !== undefined)) throw new HandlerPermissionAskError();
      if (forced) throw new Error(refreshed.reason);
      // The sealed rationale receipt remains separate authority when its
      // original issued request still asks under unchanged policy.
      if (!permissionRecheckResult && refreshed.decision !== "allow") throw new Error(refreshed.reason);
    }
    if (pluginOperationPrincipal && operationExecutionDomain) {
      services.pluginOperationGrants.assertExecutionAuthorized(
        pluginOperationPrincipal,
        operationExecutionDomain,
      );
    }
    if (pluginAuthLifecycle) {
      if (!pluginOperationPrincipal || !operationExecutionDomain) {
        throw new Error("host plugin auth lifecycle is missing governed operation admission");
      }
      pluginAuthLifecycle.beforeHandler(pluginOperationPrincipal, operationExecutionDomain);
    }
    if (!isRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)) {
      throw new Error("remote-controller-revoked");
    }
    signal.throwIfAborted();
    issueTerminalWriteAuthority();
  };

  let lateApprovalPolicyEpoch: string | undefined;
  let lateApprovalAnswerEpochs: AnswerEpochs | undefined;
  /** Before the late card is asked, its question stands across memory-only allow-rule steps while the call still asks it
   * (pending-answer-policy.ts). The answered card is judged by its `PendingAnswerCard`. */
  const lateApprovalStands = (): boolean => {
    const manager = services.permissionManager;
    const pending = permissionResult;
    if (!manager || lateApprovalAnswerEpochs === undefined || !pending?.pipelineRequest) return false;
    if (!onlyMemoryRulesChangedSince(manager, lateApprovalAnswerEpochs)) return false;
    const forced = pending.forceModal === true;
    const recheck = () => {
      permissionResult = manager.recheckPermission(pending, { acrossMemoryRuleChanges: true });
      return permissionResult;
    };
    if (!personAnswerStands(manager, lateApprovalAnswerEpochs, forced, recheck) || !permissionResult || !pendingQuestionStillAsked(pending, permissionResult)) return false;
    lateApprovalAnswerEpochs = answerEpochsOf(manager);
    lateApprovalPolicyEpoch = lateApprovalAnswerEpochs.epoch;
    return true;
  };
  const assertLateApprovalPolicyCurrent = (): void => {
    const manager = services.permissionManager;
    if (manager && lateApprovalPolicyEpoch !== manager.getPolicyEpoch()) {
      // A sibling stage's "Allow for this run", or a run that ended, does not withdraw a card that is about to be asked.
      if (lateApprovalStands()) return;
      if (permissionResult?.pipelineRequest) permissionResult = manager.recheckPermission(permissionResult);
      throw new Error(permissionResult?.reason ?? "Permission policy changed before execution.");
    }
  };

  const prepareLateApproval = async (
    signal: AbortSignal,
  ): Promise<ApprovalRequestInput> => {
    if (permissionResult?.decision !== "ask" || !(permissionResult.pipelineRequest?.automationPause || permissionResult.pipelineRequest?.userOwnedSurface || permissionResult.forceModal && permissionResult.pipelineRequest?.floor)) {
      throw new Error("Late approval requires an issued human approval decision");
    }
    const reason = permissionResult.reason;
    const userAvailable = !nobodyToAsk(invocationPermissionContext) && services.approvalGate !== undefined;
    emitPermissionReview(callbacks, {
      status: userAvailable ? "needs_approval" : "failed", toolName: toolUse.name,
      toolCategory: invocationCategory, source, reason, ...meta,
    });
    if (!userAvailable) throw new Error(NO_APPROVER_MESSAGE);
    if (sessionId === undefined) throw new Error("Automated approval is missing its session identity");
    lateApprovalAnswerEpochs = services.permissionManager ? answerEpochsOf(services.permissionManager) : undefined;
    lateApprovalPolicyEpoch = lateApprovalAnswerEpochs?.epoch;
    let permHook: Awaited<ReturnType<typeof runScriptHook>>;
    try {
      permHook = await runScriptHook(
        services.scriptHookManager, "perm", toolUse.name, source, invocationCategory,
        finalInput, sessionId, invocationPermissionContext, tool.mcpServerId, tool.pluginId,
        undefined, undefined, tool.pluginGeneration !== undefined,
        signal,
      );
    } catch (error) {
      if (!(error instanceof HookInputMutationRequest)) throw error;
      const reason = "Hook input mutation is not allowed after handler entry";
      latePermissionHookChain = hookChainFromDispatch("perm", { decision: "deny", reason, results: [...error.hooks] });
      permissionResult = refusal(reason, RULE_PROVENANCE);
      throw new Error(reason);
    }
    signal.throwIfAborted();
    latePermissionHookChain = hookChainFromDispatch("perm", permHook);
    assertLateApprovalPolicyCurrent();
    if (permHook.decision === "deny") {
      permissionResult = scriptHookRefusal(permHook);
      throw new Error(t("be_executor.hookPermissionBlock", { reason: permHook.reason }));
    }
    await services.auditWriter.auditPermissionAsk(
      toolUse.name, source, invocationCategory, finalInput,
      permissionResult, executionCwd,
      invocationPermissionContext, targetFilePath, currentAuditMetadata(finalInput), sessionId,
    );
    signal.throwIfAborted();
    assertLateApprovalPolicyCurrent();
    if (services.permissionManager && permissionResult.pipelineRequest) {
      permissionResult = services.permissionManager.recheckPermission(permissionResult);
      if (permissionResult.decision !== "ask") throw new Error(permissionResult.reason);
    }
    const hostTerminalFacts = hostTerminalApprovalFacts(tool, approvalMemory, finalInput.command);
    const classifyCurrentRule = () => classifyApprovalRuleVerdict({
          toolName: toolUse.name, source, category: invocationCategory,
          pathFields: tool.pathFields ?? [], finalInput, approvalCacheKey, executionCwd,
          allowedDirectories: invocationAllowedScope.directories,
          sensitivePathsAdjacent: sensitivePathPattern ? [sensitivePathPattern] : [],
          context: invocationPermissionContext,
          sandboxAttestation: { ...(ownerPluginSandboxRoot ? { ownerPluginSandboxRoot } : {}) },
          mcpServerId: tool.mcpServerId, workerId: tool.workerId, pluginId: tool.pluginId,
          hostShellExecutionPlan,
          ...(hostTerminalFacts.sandboxCapability ? { sandboxCapability: hostTerminalFacts.sandboxCapability } : {}),
        });
    const ruleAssessment = permissionResult.reviewer?.verdict === undefined && permissionResult.forceModal !== true && !permissionResult.pipelineRequest?.userOwnedSurface
      ? classifyCurrentRule() : undefined;
    // A forced card is graded for display only: it carries the verdict, never a rule basis.
    const forcedCardVerdict = permissionResult.reviewer?.verdict === undefined && permissionResult.forceModal === true && !permissionResult.pipelineRequest?.userOwnedSurface
      ? approvalCardRuleVerdict(classifyCurrentRule().verdict, true, permissionFloorCode(permissionResult.reasonCode), permissionResult.pipelineRequest?.competingFloor?.code) : undefined;
    const readjudicationAssessment = source === "plugin" && context.pluginRuntimeInstance !== undefined &&
      permissionResult.forceModal !== true && !evaluationContext.headless &&
      !permissionResult.pipelineRequest?.userOwnedSurface &&
      (permissionResult.reviewer?.verdict?.level === "high" || ruleAssessment?.verdict.level === "high")
      ? ruleAssessment ?? classifyCurrentRule() : undefined;
    const readjudicationBasis = readjudicationAssessment?.verdict.level === "high"
      ? createPluginReadjudicationBasis({
          toolName: toolUse.name, source, pluginId: tool.pluginId, category: invocationCategory,
          finalInput, executionCwd, trustOrigin: invocationPermissionContext.trustOrigin, approvalCacheKey,
          ruleVerdict: readjudicationAssessment.verdict,
          reviewerVerdict: permissionResult.reviewer?.verdict, reviewerOutcome: permissionResult.reviewer?.outcome,
          runtimeInstance: context.pluginRuntimeInstance, sandboxCapability: readjudicationAssessment.ctx.sandboxCapability,
        }) : undefined;
    return {
      id: randomUUID(),
      ...(invocationPermissionContext.unattributedApproval ? {} : { sessionId }),
      ...(source === "plugin" && tool.pluginId ? { sourcePluginId: tool.pluginId } : {}),
      category: "tool", kind: "tool", toolName: toolUse.name,
      toolCategory: invocationCategory, source, trustOrigin: invocationPermissionContext.trustOrigin,
      args: finalInput, reason: approvalReasonPrefix ? `${approvalReasonPrefix} ${reason}` : reason,
      ...(approvalReasonPrefix ? { approvalReasonPrefix } : {}),
      createdAt: Date.now(), abortSignal,
      ...browserApprovalCardFacts(tool, approvalMemory),
      ...(permissionResult.forceModal ? { forceExplicit: true as const, allowedChoices: ["allow-once", "deny-once"] as const, durableApprovalRecordAllowed: false } : {}),
      ownerUnattended: startedOnCommandLine(invocationPermissionContext.start),
      ...(approvalRequestTarget(targetFilePath, linkedTargets, permissionResult.reasonCode) ? { target: approvalRequestTarget(targetFilePath, linkedTargets, permissionResult.reasonCode) } : {}),
          ...approvalTargetAbsence(toolUse.name, source, approvalRequestTarget(targetFilePath, linkedTargets, permissionResult.reasonCode), executionCwd),
      ...approvalReasonFields(permissionResult, { fileTarget: targetFilePath !== undefined && invocationCategory !== "shell", shell: invocationCategory === "shell", commandText: { command: finalInput.command, powerShell: isCanonicalPowerShellTool(tool) },
        externalContentNote: hostTerminalFacts.hostTerminal?.afterExternalContent === true,
            surfaceReviewFallback: userOwnedSurfaceCardFacts(permissionResult).userOwnedSurfaceReviewFallback === true }),
      sensitivePathPattern, evaluationContext,
      ...(commandRoute === undefined ? {} : { commandRoute }),
      ...(approvalCacheKey ? { approvalCacheKey } : {}),
      ...(approvalMemory ? { approvalMemory } : {}),
      ...(approvalPurpose ? { approvalPurpose } : {}),
      ...(verifiedShellCommand ? { verifiedShellCommand } : {}),
      ...(hostShellRequiresExplicitApproval && hostShellExecutionPermitBinding ? { hostShellExecutionPermitBinding } : {}),
      ...(processCwd === undefined ? {} : { processCwd }),
      reviewerVerdict: permissionResult.reviewer?.verdict,
      reviewerOutcome: permissionResult.reviewer?.outcome,
      reviewerApprovalBasis: permissionResult.reviewer?.approvalBasis,
      ...(readjudicationBasis === undefined ? {} : { readjudicationBasis }),
      ...(ruleAssessment ? { ruleVerdict: ruleAssessment.verdict, approvalRuleBasis: ruleAssessment.basis } : {}),
      ...(forcedCardVerdict ? { ruleVerdict: forcedCardVerdict } : {}),
      ...(hostShellExecutionPlanAudit && invocationPermissionContext.disposableSubstrate === undefined
        ? { executionPlan: hostShellExecutionPlanAudit }
        : { sandboxCapability: invocationPermissionContext.disposableSubstrate
            ? disposableContainerCapability(invocationPermissionContext.disposableSubstrate)
            : resolveReviewerSandboxCapability(source, toolUse.name, tool.mcpServerId, tool.workerId, tool.pluginId, hostShellExecutionPlan) }),
      ...mcpIsolationCardFact(tool),
      ...hostTerminalFacts,
      ...userOwnedSurfaceCardFacts(permissionResult),
    };
  };

  let lateApprovalDecision: ApprovalDecision | undefined;
  let approvalCancellationContent: string | undefined;
  const requestLateApproval = async (request: ApprovalRequestInput): Promise<void> => {
    lateApprovalDecision = undefined;
    abortSignal?.throwIfAborted();
    assertIssuedConversationShellRoute(hostShellExecutionPlan);
    if (permissionResult?.decision !== "ask" || !(permissionResult.pipelineRequest?.automationPause ||
        permissionResult.forceModal && permissionResult.pipelineRequest?.floor)) {
      throw new Error("Late approval requires an issued human approval decision");
    }
    assertLateApprovalPolicyCurrent();
    if (services.permissionManager && permissionResult.pipelineRequest) {
      permissionResult = services.permissionManager.recheckPermission(permissionResult);
      if (permissionResult.decision !== "ask") throw new Error(permissionResult.reason);
    }
    // The host-terminal facts are read now, as the card is asked: external content may have reached the turn since it was prepared.
    const lateHostTerminalFacts = hostTerminalApprovalFacts(tool, approvalMemory, finalInput.command);
    const lateSurfaceFacts = userOwnedSurfaceCardFacts(permissionResult);
    // The surface facts, the code of the decision that asked included, are the recheck's own: a card that is no longer a surface card carries none.
    const liveRequest: ApprovalRequestInput = { ...request, invocationToolUseId: toolUse.id,
      ...(hostShellExecutionPlan === undefined ? {} : { hostShellExecutionPlan }),
      userOwnedSurface: undefined, userOwnedSurfaceReviewFallback: undefined, reasonCode: undefined,
      ...browserApprovalCardFacts(tool, approvalMemory),
      reason: approvalReasonPrefix ? `${approvalReasonPrefix} ${permissionResult.reason}` : permissionResult.reason,
      ...approvalReasonFields(permissionResult, { fileTarget: false, shell: invocationCategory === "shell", commandText: { command: finalInput.command, powerShell: isCanonicalPowerShellTool(tool) }, externalContentNote: lateHostTerminalFacts.hostTerminal?.afterExternalContent === true,
        surfaceReviewFallback: lateSurfaceFacts.userOwnedSurfaceReviewFallback === true }),
      ...(permissionResult.forceModal ? {
        forceExplicit: true as const, allowedChoices: ["allow-once", "deny-once"] as const, durableApprovalRecordAllowed: false,
        ...(lateApprovalPolicyEpoch !== undefined && offersFloorSessionAllow(permissionResult)
          ? {
              floorSessionAllowed: true as const,
              floorSessionPolicyEpoch: lateApprovalPolicyEpoch,
              ...(hostTerminalRoute?.floorPlan === undefined ? {} : { hostShellExecutionPlan: hostTerminalRoute.floorPlan }),
            }
          : {}),
      } : {}),
      ...lateHostTerminalFacts,
      ...lateSurfaceFacts,
    };
    const policyChanged = "Permission policy changed before execution.";
    const manager = services.permissionManager;
    const card = manager ? openPendingAnswerCard(manager, permissionResult,
      () => context.checkCurrentPermission?.() ?? refusal(policyChanged, RULE_PROVENANCE), "stale-reasked",
      { gate: services.approvalGate!, requestId: liveRequest.id, action: cardAction, uses: ["rule-save", ...answerUses] }) : undefined;
    const approvalPort: Pick<ApprovalPort, "requestAndWait"> = services.approvalGate!;
    let decision = await approvalPort.requestAndWait(bindPendingAnswerRequest(liveRequest, card));
    if (!abortSignal?.aborted) assertIssuedConversationShellRoute(hostShellExecutionPlan);
    admitApprovalAnswer(decision, { requestId: liveRequest.id, toolName: toolUse.name, toolUseId: toolUse.id });
    lateApprovalDecision = decision;
    if (abortSupersedesApprovalDecision(abortSignal, decision)) abortSignal?.throwIfAborted();
    // A settled refusal is terminal before the refreshed policy is consulted.
    if (isSettledRefusal(decision)) {
      const failure = approvalFailureOutcome(decision, toolUse.name);
      if (isHostApprovalCancelledDecision(decision)) approvalCancellationContent = failure?.content;
      permissionResult = failure?.permission ?? refusal(request.reason, answeredApprovalProvenance(decision));
      throw new Error(failure?.content ?? request.reason);
    }
    let currentEpoch = manager?.getPolicyEpoch();
    let cardAnswer: StandingAnswer | undefined;
    if (manager && card) {
      const policyMoved = currentEpoch !== card.epochs.epoch;
      personAnswerStands(card, decision);
      const verdict = card.verdict ?? { kind: "policy-changed" as const };
      if ("fresh" in verdict && (policyMoved || verdict.kind === "stale")) permissionResult = verdict.fresh;
      // A stale Allow is asked again on a new card; a Deny stands as the person's Deny.
      if (verdict.kind === "stale" && !isHostApprovalRejectedDecision(decision)) {
        humanApproved = undefined;
        terminalWriteAuthority = undefined;
        return;
      }
      if (verdict.kind === "stands") cardAnswer = verdict.proof;
      if (verdict.kind === "recheck-failed") {
        permissionResult = refusal(verdict.reason, HOST_PROVENANCE);
        throw new Error(verdict.reason);
      }
      const invalidationReason = verdict.kind === "policy-changed" ? policyChanged : verdict.kind === "denied" ? verdict.fresh.reason : undefined;
      // The allow the person asked this card to remember is written only now that its answer stands; the policy it moved is the approved one.
      const save = invalidationReason === undefined ? await saveStandingAnswerRule(card, decision) : undefined;
      if (abortSupersedesApprovalDecision(abortSignal, decision)) abortSignal?.throwIfAborted();
      if (save?.saved) currentEpoch = manager.getPolicyEpoch();
      const refusalReason = invalidationReason ?? save?.refusal;
      if (refusalReason !== undefined) {
        permissionResult = { ...permissionResult, decision: "deny", reason: refusalReason, provenance: RULE_PROVENANCE };
        throw new Error(refusalReason);
      }
    }
    const surfaceResolution = services.permissionManager ? await resolveUserOwnedSurfaceApproval({
      manager: services.permissionManager, gate: services.approvalGate!, permission: permissionResult, decision,
      answer: cardAnswer, action: cardAction, uses: answerUses, request: liveRequest, sessionId,
      review: async permission => await dispatchReviewerForInteractiveAuto(services.permissionManager, toolUse.name, source, invocationCategory, tool.pathFields ?? [], finalInput, invocationAllowedScope.directories, sensitivePathPattern ? [sensitivePathPattern] : [], invocationPermissionContext, evaluationContext, { ...(ownerPluginSandboxRoot ? { ownerPluginSandboxRoot } : {}) }, callbacks, meta, approvalPurpose, hostShellExecutionPlan, abortSignal, undefined, sessionId, permission) ?? permission,
    }) : { permission: permissionResult, decision, answer: undefined, provenance: undefined };
    permissionResult = surfaceResolution.permission;
    decision = surfaceResolution.decision;
    lateApprovalDecision = decision;
    if (abortSupersedesApprovalDecision(abortSignal, decision)) abortSignal?.throwIfAborted();
    const failure = surfaceResolution.provenance === undefined ? approvalFailureOutcome(decision, toolUse.name) : null;
    if (failure) {
      permissionResult = failure.permission;
      if (isHostApprovalCancelledDecision(decision)) approvalCancellationContent = failure.content;
      throw new Error(failure.content);
    }
    humanApproved = surfaceResolution.answer;
    // Without a permission manager no card is judged, so the allow carries no standing answer and reaches no permit.
    const approved = manager ? humanApproved !== undefined : decision.choice.startsWith("allow") && !isHostApprovalRejectedDecision(decision);
    // The person's Deny stands whatever the policy now says of the call: an allow the re-check found never overrides it.
    if (!approved && (permissionResult.decision !== "allow" || decision.choice.startsWith("deny"))) {
      permissionResult = refusal(permissionResult.decision === "deny" ? permissionResult.reason : request.reason, surfaceResolution.provenance ?? answeredApprovalProvenance(decision));
      throw new Error(permissionResult.reason);
    }
    if (approved) {
      permissionResult = answeredPermission({ ...permissionResult, decision: "allow", reason: `user approved approval request (${decision.choice})` }, decision);
    }
    approvedPolicyEpoch = currentEpoch;
    issueTerminalWriteAuthority();
    if (hostShellExecutionPlan && hostShellExecutionPermitBinding && requiresShellPermit()) {
      if (!hostShellRequiresExplicitApproval) recordHostShellPolicyAuthorization(hostShellExecutionPermitBinding, humanApproved);
      // The answer to the card that got `decision`: the fallback card's when one was asked, else this card's.
      const permit = mintHostShellExecutionPermit({ plan: hostShellExecutionPlan, answer: hostShellRequiresExplicitApproval ? humanApproved ?? cardAnswer : undefined,
        permissionManager: services.permissionManager, binding: hostShellExecutionPermitBinding });
      if (!permit) throw new Error(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR);
      executionContext.hostShellExecutionPermit = permit;
    }
  };

  const attemptHandler = async (signal: AbortSignal): Promise<Awaited<ReturnType<Tool["execute"]>>> => {
    terminalWriteRefused = false;
    terminalReapproval = undefined;
    const finalExecutionRouteGrant = finalizeExecutionRouteGrant === undefined
      ? executionRouteGrant
      : await finalizeExecutionRouteGrant();
    // Named in the type, so that a tool never starts without an answer to what the person closed.
    const ctx: ToolExecutionContext & { savedFileDenies: ToolExecutionContext["savedFileDenies"]; secretsClosedIn: string | undefined } = {
      ...executionContext,
      savedFileDenies: await services.permissionManager?.savedFileDenies(executionCwd),
      // Decided as with nobody there: also in the run of a schedule whose chat a window shows only by now.
      secretsClosedIn: nobodyToAsk(invocationPermissionContext) || permissionResult.pipelineRequest?.headless === true ? executionCwd : undefined,
      ...(context.fileTargetSeal === undefined ? {} : { fileTargetSeal: context.fileTargetSeal }),
      ...(context.authorizeGrepCandidate === undefined ? {} : { authorizeGrepCandidate: context.authorizeGrepCandidate }),
      ...(context.imageTargetPath === undefined ? {} : { imageTargetPath: context.imageTargetPath }),
      ...(approvalMemory?.kind === "key" ? { metadata: {
        ...executionContext.metadata, [APPROVAL_MEMORY_SCOPE_METADATA_KEY]: approvalMemory.scope,
      } } : {}),
      ...(finalExecutionRouteGrant === undefined ? {} : { executionRouteGrant: finalExecutionRouteGrant }),
      abortSignal: signal,
    };
    if (!await refreshRemoteControllerBoundToSession(invocationPermissionContext.remoteControllerAuthority, sessionId)) throw new Error("remote-controller-revoked");
    if (context.refreshApprovedInvocation && !await context.refreshApprovedInvocation()) throw new Error("Approval authority expired");
    // Whatever lets a command start after outside content, a host it then contacts is decided with the floor of the turn.
    const liftedFloor = readOnlyFiles(invocationPermissionContext.content)
      || permissionResult?.pipelineRequest?.shell !== undefined && invocationPermissionContext.otherPrincipal
      ? otherPrincipalFloor("This principal requires local approval for the action.", floorFromFileReads(invocationPermissionContext.content)) : undefined;
    // Only a contained start keeps outside content away until a network contact reports it. A command whose route does not say so counts.
    if ((commandRoute !== undefined || isCanonicalBashTool(tool) || isCanonicalPowerShellTool(tool)) && commandRoute?.kind !== "contained") invocationPermissionContext.onOtherCommandContent?.();
    let execution: ReturnType<Tool["execute"]>;
    try {
      execution = runWithToolExecutionCwd(executionCwd, () =>
        runWithEffectLedger(effectLedger, () =>
          runWithEffectGateContext(
            {
              headless: invocationPermissionContext.headless === true,
              ...(attendedHostDecision ? { assertShellAttendance } : {}),
              executionCwd,
              abortSignal: signal,
              permissionContext: { ...(typedAddressesHold ? { typedAddressesHold } : {}), admissionDenial: permissionResult?.pipelineRequest?.admissionDenial, floor: permissionResult?.pipelineRequest?.floor ?? liftedFloor, exfiltration: permissionResult?.pipelineRequest?.exfiltration, manualRerun: invocationPermissionContext.manualRerun, start: invocationPermissionContext.start, remoteControllerAuthority: invocationPermissionContext.remoteControllerAuthority, permissionStoreError: invocationPermissionContext.permissionStoreError },
              ...(invocationPermissionContext.onOtherCommandContent ? { onNetworkContact: invocationPermissionContext.onOtherCommandContent } : {}),
              approvalSurface: invocationPermissionContext.approvalSurface,
              unattributedApproval: invocationPermissionContext.unattributedApproval,
              ...(permissionResult?.pipelineRequest?.ownExtensionPage ? { ownExtensionPage: true as const } : {}),
              ...(invocationPermissionContext.content ? { content: invocationPermissionContext.content } : {}),
              toolName: toolUse.name,
              toolUseId: toolUse.id,
              ...(sessionId === undefined ? {} : { sessionId }),
            },
            () => {
              signal.throwIfAborted();
              assertShellAttendance();
              assertHandlerAdmission(signal);
              if (context.replayRootBinding) {
                const replayRoot = checkReplayRootBinding(context.replayRootBinding);
                if (!replayRoot.valid) throw new Error(replayRoot.reason);
              }
              const observedRoute: CommandRoute | undefined = commandRoute?.kind === "host" && commandRoute.reason === "git-bash-host"
                ? { ...commandRoute, authorization: humanApproved !== undefined ? "approved-once"
                  : permissionResult?.reasonCode === GIT_BASH_HOST_RULE_REASON_CODE ? "saved-project-rule"
                  : permissionResult?.reasonCode === SHELL_CONVERSATION_REASON_CODE ? "conversation-allow"
                  : permissionResult?.reasonCode === VERIFIED_HOST_READ_REASON_CODE ? "verified-host-read"
                  : permissionResult?.reasonCode === IN_PROJECT_READ_ONLY_REASON_CODE ? "in-project-read-only" : "approved-once" }
                : commandRoute;
              return runWithAgentObservationInvocation({ sessionId, toolUseId: toolUse.id, commandRoute: observedRoute },
                () => {
                  const denial = services.skillAdmissionCheck?.(sessionId, toolUse.name, finalInput);
                  if (denial) throw new Error(denial);
                  if (context.approvedInvocation && !context.approvedInvocation(tool, finalInput)) throw new Error("The approved output changed");
                  handlerAdmissionBlocked = false;
                  // Every decision for this call, a late card at handler admission included, is final here; the next
                  // member of a parallel segment may now take its decision while this handler runs.
                  services.releaseOrderedDecision?.();
                  // A browser_execute inner call stopped after its approval (a run refusal or a page dialog) never acts. It is
                  // acting from its first page action, which the handler reports once any site card inside it resolved;
                  // a run stop then lets it finish.
                  if (isBrowserActionTool(tool)) {
                    signal?.throwIfAborted();
                    ctx.browserActionActing = () => {
                      signal.throwIfAborted();
                      context.onBrowserActionActing?.();
                    };
                  }
                  return tool.execute(finalInput, ctx);
                },
                preparedShellInvocation ? preparedShellCommand(preparedShellInvocation).homePath : undefined, signal);
            },
            (permission) => {
              effectNoApprover = true;
              effectUnanswered ??= permission;
              if (permission?.reasonCode === RULE_ASK_NO_APPROVER_CODE) effectAskRuleDenial ??= permission;
            },
            (verdict) => {
              if (effectApprovalRefusal?.kind !== "person-denied" &&
                (!effectApprovalRefusal || verdict.kind === "person-denied" || verdict.kind === "recheck-failed")) {
                effectApprovalRefusal = verdict;
              }
            },
          ),
        ),
      );
    } catch (error) {
      if (error instanceof HandlerPermissionAskError) {
        // Hook and required ask-audit work retain the attempt's cancellation
        // and settlement ownership. Only waiting for the person moves outside.
        const request = await prepareLateApproval(signal);
        throw new HandlerApprovalRequiredError(request);
      }
      throw error;
    }
    if (!awaitCancellationSettlement) return execution;
    return execution.catch((error: unknown) => {
      settledTaskError = errorMessage(error);
      throw error;
    });
  };

  const executeAdmittedHandler = async (): Promise<ToolCeilingOutcome<Awaited<ReturnType<Tool["execute"]>>>> => {
    while (true) {
      const attempt = await runWithCeiling(attemptHandler, effectiveCeilingMs, abortSignal, toolUse.name);
      if (!attempt.ok && attempt.reason === "user-abort" && browserCardAborted) permissionResult = userAbortRefusal();
      if (attempt.ok || attempt.reason !== "error") return attempt;
      const browserFailure = browserApprovalErrorOf(attempt.error);
      if (browserFailure) {
        permissionResult = browserFailure.permission;
        if (browserFailure.cancelled) {
          approvalCancellationContent = attempt.error.message;
          return { ...attempt, reason: "user-abort" };
        }
      }
      if (!(attempt.error instanceof HandlerApprovalRequiredError)) return attempt;
      // No execution timer survives a refused admission. User consent uses
      // the same card timeout and caller cancellation as ordinary approval.
      try {
        await requestLateApproval(attempt.error.request);
      } catch (error) {
        if (error instanceof ConversationShellRouteChangedError) throw error;
        const userAbort = abortSupersedesApprovalDecision(abortSignal, lateApprovalDecision);
        const cancelled = userAbort || lateApprovalDecision !== undefined && isHostApprovalCancelledDecision(lateApprovalDecision);
        // A late approval that failed without a refusal of its own ends as the host's.
        if (!userAbort && permissionResult?.decision !== "deny") permissionResult = refusal(errorMessage(error), HOST_PROVENANCE);
        return {
          ok: false,
          // A late deny the person answered ends as their denial, not as the seal's.
          reason: cancelled ? "user-abort" : "error",
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    }
  };
  const outcome = await executeAdmittedHandler().finally(() => liveOutputRelay?.end());
  if (!outcome.ok && outcome.reason === "error" && outcome.error instanceof ConversationShellRouteChangedError) throw outcome.error;
  if (runTrust) await runTrust.finish({ handlerPending: outcome.settlement !== undefined });
  const cancellationSettlement =
    !outcome.ok &&
    (outcome.reason === "ceiling" || outcome.reason === "user-abort") &&
    outcome.settlement &&
    awaitCancellationSettlement
      ? await outcome.settlement
      : undefined;
  if (
    resolvedPluginOperation &&
    operationExecutionDomain
  ) {
    if (
      resolvedPluginOperation.rule.kind === "write" ||
      outcome.settlement
    ) {
      // Declared writes and any interrupted governed execution may have
      // changed remote state. Advance before the exclusive lease can release.
      services.pluginOperationGrants.markDomainMutation(
        operationExecutionDomain,
      );
    }
  }
  if (
    outcome.settlement &&
    resolvedPluginOperation &&
    pluginOperationPrincipal
  ) {
    deferredOperationSettlement = outcome.settlement;
    terminationReason = "indeterminate";
    // The ceiling and the quit seal are the host's stops; the invocation's principal decided nothing here.
    const hostStopped = !outcome.ok && outcome.reason === "ceiling" || isHostExitAbort(abortSignal?.reason);
    await appendToolInvocationAudit({
      ts: new Date().toISOString(),
      auditId: randomUUID(),
      tool: toolUse.name,
      source,
      category: invocationCategory,
      trustOrigin: hostStopped ? "unknown" : invocationPermissionContext.trustOrigin,
      decision: "deny",
      denyReasons: [{
        reason: "authorized governed operation remains unsettled after interruption",
        source: "plugin-operation-execution",
      }],
      pluginOperation: {
        pluginId: pluginOperationPrincipal.ownerPluginId,
        operation: resolvedPluginOperation.operation,
        outcome: "indeterminate",
        ...(consumedPluginOperationGrantId
          ? { grantId: consumedPluginOperationGrantId }
          : {}),
      },
    });
    indeterminateSettlementTracked = true;
  }
  const switchedOff = !outcome.ok && outcome.reason === "user-abort" && isExtensionSwitchedOffAbort(abortSignal?.reason);
  // The switch-off also withdraws a card of the running call; that is no refusal of its own.
  const effectPermissionRefusal = effectApprovalRefusal === undefined || switchedOff && effectApprovalRefusal.kind === "host-refused" ? undefined
    : effectApprovalRefusal.kind === "denied" ? refusal(effectApprovalRefusal.fresh.reason, RULE_PROVENANCE)
    : refusal(effectApprovalRefusal.reason, effectApprovalRefusal.kind === "person-denied" ? effectApprovalRefusal.provenance : HOST_PROVENANCE);
  if (effectNoApprover && effectApprovalRefusal?.kind !== "person-denied") {
    // The host effect boundary latched this before blocking the mutation. An extension may catch that denial, but it cannot turn the
    // missing person into a result of its own.
    meta.hostDenial = "no-approver";
    content = unansweredRefusal(NO_APPROVER_MESSAGE, effectUnanswered);
    // A shell reports only a connection without the permission it asked for. The command ran, so what it wrote comes first.
    const ran = outcome.ok && effectUnanswered === undefined && isNativeShellRequest({ kind: invocationCategory, name: toolUse.name, source }) ? outcome.value : undefined;
    if (ran?.output.trim() && !isHostRefusal(ran) && !isShellExecutableRefusal(ran)) content = `${ran.output}\n\n${content}`;
    isError = true;
    terminationReason = "error";
  } else if (effectPermissionRefusal !== undefined) {
    permissionResult = effectPermissionRefusal;
    content = effectPermissionRefusal.reason;
    isRefusalText = true;
    isError = true;
    terminationReason = "error";
  } else if (outcome.ok) {
    const result = outcome.value;
    if (result.isError && terminalReapproval) {
      context.onHostTerminalWriteRefused?.(terminalReapproval.generation, terminalReapproval.policyEpoch);
    }
    sandboxBlock = sandboxBlockForResult(result);
    shellExecutableRefused = isShellExecutableRefusal(result);
    handlerRefused = shellExecutableRefused || isHostRefusal(result);
    content = result.output;
    isError = result.isError;
    // MCP Apps §3.2 — propagate uiPayload from tool metadata
    if (result.metadata?.uiPayload) {
      uiPayload = result.metadata.uiPayload as import("../mcp/types.js").McpUiPayload;
    }
    if (Object.prototype.hasOwnProperty.call(result.metadata ?? {}, "rawResult")) {
      rawResult = result.metadata?.rawResult;
    }
    // view_image et al. — an image the model should see travels on a sibling
    // field; the Claude mapper turns it into an image block, other vendors keep
    // the text placeholder.
    if (result.image) {
      image = result.image;
    }
    if (source === "builtin" && (result === UNANSWERED_ACTIVATION || result === LOCAL_FETCH_REFUSAL || result === LOCAL_FETCH_REFUSAL_IN_SCHEDULE)) {
      preflightRefusal = result.output;
    }
    onlyFileReads = source === "builtin" && result.onlyFileReads === true;
    const browserPreview = source === "builtin" ? parseBrowserPreviewImage(result.browserPreview) : null;
    if (browserPreview) meta.browserPreview = browserPreview;
    if (isError) terminationReason = "error";
  } else {
    if (requireSavedHeadlessRule && outcome.reason === "error" && outcome.error instanceof HeadlessHostRuleRequiredError) {
      assertIssuedConversationShellRoute(hostShellExecutionPlan);
      permissionResult = headlessHostRuleRefusal(outcome.error);
      meta.hostDenial = outcome.error.reasonCode;
    }
    handlerRefused = outcome.reason === "error" && isHostRefusal(outcome.error);
    if (
      outcome.reason === "ceiling" ||
      outcome.reason === "user-abort"
    ) {
      interruptionReason = outcome.reason;
    }
    const hostShutdown = outcome.reason === "user-abort" && approvalCancellationContent === undefined && isHostExitAbort(abortSignal?.reason);
    if (hostShutdown && terminationReason !== "indeterminate") {
      terminationReason = "host-shutdown";
    } else if (terminationReason !== "indeterminate") {
      // The plain record names the interruption even while an ordinary handler is still settling.
      terminationReason = outcome.reason;
    }
    // Ceiling expiry is a RETRYABLE tool error, never a throw that ends the
    // turn. Shell tools recover by naming a larger `timeoutSeconds`; no other
    // tool — builtin, plugin, or MCP — has such a field (audited: only
    // bash/powershell expose one), so for them the guidance has to carry the
    // recovery instead: say the HOST bound the call, and that the way through
    // is narrower work, not a longer wait it has no way to ask for.
    content =
      outcome.reason === "ceiling"
        ? t("be_executor.toolCeilingExceeded", {
            name: toolUse.name,
            seconds: String(Math.round(effectiveCeilingMs / 1000)),
          })
        : outcome.reason === "user-abort"
          ? switchedOff ? t(handlerAdmissionBlocked ? "be_executor.extensionSwitchedOffBeforeRun" : "be_executor.extensionSwitchedOff")
            : approvalCancellationContent ?? t("be_executor.toolExecutionCancelled")
          : outcome.error.message || t("be_executor.toolExecutionUnknownError");
    if (cancellationSettlement) {
      // Only the settled output/error is diagnostic text. In particular, a
      // late success is no proof of rollback, and UI/raw metadata is withheld.
      content += cancellationSettlement.ok
        ? "\n\n[Tool result after interruption]\n"
        : "\n\n[Tool error after interruption]\n";
      const raw = cancellationSettlement.ok
        ? cancellationSettlement.value.output
        : settledTaskError ?? cancellationSettlement.error.message;
      const notice = cancellationSettlement.ok ? cancellationSettlement.value.notice : undefined;
      const bounded = boundInterruptionDetail(raw, notice);
      settledToolDetail = { raw, notice, start: content.length, boundedLength: bounded.length };
      content += bounded;
    }
    isError = true;
  }

  // ── Effect shadow (observability only) ───────────────────────────
  // The execution has returned, so the per-invocation ledger now holds the
  // host-observed effects. This is the dedicated shadow reconciliation log
  // (NOT the HMAC audit-grade channel). `hasMutatingEffect` is the host-owned
  // read/write classification for this call; it drives NO permission decision
  // here — a later read-recognition gate consumes it.
  const effectSummary = effectLedger.summary();
  const cleanObservation = !effectSummary.observationIncomplete && !effectSummary.hasMutatingEffect;
  if (
    operationExecutionDomain &&
    resolvedPluginOperation?.rule.kind === "read" &&
    !outcome.settlement &&
    !cleanObservation
  ) {
    services.pluginOperationGrants.markDomainMutation(
      operationExecutionDomain,
    );
  }
  // Propagate a MUTATING inner invocation onto the parent (outer wrapper)
  // ledger. Without this a read-declared wrapper W that delegates a mutation
  // via callTool(M) would record `hasMutatingEffect:false` on its OWN ledger
  // (M's write lives only on M's inner ledger), which a later read-recognition
  // gate could treat as a confirmed read — fail-permissive. The marker surfaces
  // W's ledger as mutating. Effect class from the SOT.
  if (parentEffectLedger && effectSummary.hasMutatingEffect) {
    parentEffectLedger.record({
      kind: "callTool-child",
      effect: CHOKEPOINT_EFFECT["callTool-child"],
      target: tool.name,
    });
  }
  // A signed read declaration alone cannot mint freshness. Stage the receipt
  // only after a successful Host-observable plugin execution with no mutation.
  // Publication waits until post hooks and the required final audit are both
  // durably complete below.
  if (
    !isError &&
    tool.source === "plugin" &&
    resolvedPluginOperation?.rule.kind === "read" &&
    pluginOperationPrincipal &&
    services.pluginOperationGrants.canRecordRead(
      pluginOperationPrincipal,
      operationExecutionDomain!,
    ) &&
    cleanObservation &&
    satisfiesDeclaredReadResultStatus(
      rawResult,
      resolvedPluginOperation.rule.successfulResultStatuses,
    )
  ) {
    pendingReadReceipt = {
      principal: pluginOperationPrincipal,
      readTool: toolUse.name,
      readOperation: resolvedPluginOperation.operation,
      domainKey: operationExecutionDomain!,
    };
  }
  // Emit the EFFECT shadow record for plugin/MCP invocations (builtins never
  // touch the hostApi closures, so their ledger is empty — no reconciliation
  // value). `hostObservable` is false for external MCP tools: their effects are
  // NOT host-mediated, so an empty ledger is NOT a confirmed read and a later
  // read-recognition gate MUST fail closed on it. In-process plugin tools route
  // through the instrumented hostApi closures, so they are host-observable.
  if (tool.source === "plugin" || tool.source === "mcp") {
    emitEffectShadowLog(
      {
        toolName: tool.name,
        source: tool.source,
        ...(tool.pluginId ? { pluginId: tool.pluginId } : {}),
        hostObservable: tool.source === "plugin",
        hostObservedEffect: effectSummary,
      },
    );
  }
  if (
    operationExecutionLease &&
    !deferredOperationSettlement
  ) {
    // Keep the exclusive governed-operation lease through every terminal audit,
    // rationale transition, receipt publication, and callback. User-abort is a
    // terminal result too; it cannot release before its final audit persists.
    holdOperationLeaseForFinalBoundary = true;
  }
  } catch (error) {
    ownedOutputCapture?.abandon?.();
    throw error;
  } finally {
    if (!holdOperationLeaseForFinalBoundary) {
      completePluginAuthFailure(
        new Error(
          "governed plugin auth invocation ended before a successful terminal audit",
        ),
      );
    }
    if (
      operationExecutionLease &&
      deferredOperationSettlement &&
      indeterminateSettlementTracked &&
      pluginOperationPrincipal &&
      resolvedPluginOperation
    ) {
      const lease = operationExecutionLease;
      const pluginId = pluginOperationPrincipal.ownerPluginId;
      const operation = resolvedPluginOperation.operation;
      const grantId = consumedPluginOperationGrantId;
      const settlement = deferredOperationSettlement.then(undefined, (error: unknown) => {
        log.error(
          "late plugin operation settlement tracking failed; domain remains poisoned for %s: %s",
          toolUse.name,
          errorMessage(error),
        );
        throw error;
      });
      const pluginOperationRow = (outcome: "settled" | "indeterminate") => ({
        ts: new Date().toISOString(),
        auditId: randomUUID(),
        tool: toolUse.name,
        source,
        category: invocationCategory,
        trustOrigin: provenanceTrustOrigin(RULE_PROVENANCE, "allow", invocationPermissionContext.trustOrigin),
        pluginOperation: {
          pluginId,
          operation,
          outcome,
          ...(grantId ? { grantId } : {}),
        },
      });
      trackDetachedToolInvocation(
        settlement,
        async () => {
          try {
            await appendToolInvocationAudit({ ...pluginOperationRow("settled"), decision: "allow" });
            lease.release();
          } catch (error) {
            log.error(
              "late plugin operation settlement audit failed; domain remains poisoned for %s: %s",
              toolUse.name,
              errorMessage(error),
            );
            throw error;
          }
        },
        // The worker is stopped with its plugin; its settlement is no longer recorded.
        () => appendToolInvocationAudit({
          ...pluginOperationRow("indeterminate"),
          decision: "deny",
          denyReasons: [{ reason: "host-shutdown", source: "plugin-operation-execution" }],
          // The seal stopped the worker; the invocation's principal decided nothing here.
          trustOrigin: "unknown",
        }),
      );
    } else if (operationExecutionLease && deferredOperationSettlement) {
      void deferredOperationSettlement.catch((error) => {
        log.error(
          "unaudited late plugin operation settlement tracking failed; domain remains poisoned for %s: %s",
          toolUse.name,
          errorMessage(error),
        );
      });
      log.error(
        "plugin operation interruption audit failed; domain remains poisoned for %s",
        toolUse.name,
      );
    } else if (!holdOperationLeaseForFinalBoundary) {
      operationExecutionLease?.release();
    }
  }

  // The safety filter reads what the tool brought back before hooks, history and the model do. It decides nothing about the call.
  const isToolText = settledToolDetail !== undefined || (!isRefusalText && interruptionReason === undefined);
  const checked = isToolText ? await checkToolResult?.({ name: toolUse.name, input: finalInput, content, tokenCap: resultTokenCap, signal: turnAbortSignal }) : undefined;
  if (checked) {
    meta.safetyFilter = checked.mark;
    if (checked.content !== undefined) {
      content = checked.content;
      settledToolDetail = undefined;
    }
    if (checked.held) {
      image = undefined;
      uiPayload = undefined;
      rawResult = undefined;
      // The saved full output is dropped with it, so no later read finds it.
      outputArtifact = undefined;
    }
  }

  if (interruptionReason === "user-abort") {
    const durationMs = Date.now() - startTime;
    const displayContent = maskExecutionOutput(content, settledToolDetail, isPiiRedactionEnabled()).masked;
    // Mark BEFORE any onToolEnd/meta consumer reads it: the same `meta` object
    // reaches the live renderer event and the persisted tool_result meta, so
    // setting it here is what makes both paths agree.
    meta.cancelled = true;
    try {
      if (!rationaleResumeContext?.started) {
        callbacks?.onToolEnd?.(toolUse.name, displayContent, true, meta, undefined, durationMs);
      }
      // An abort mid-execution is a cancellation: a user abort keeps the call's allow, the quit writes the host's deny.
      await auditCancelledToolCall(
        sessionId,
        toolUse.name,
        source,
        trust,
        finalInput,
        displayContent,
        true,
        startTime,
        isHostExitAbort(abortSignal?.reason) ? hostShutdownDenial() : permissionResult,
        rateResult.remaining,
        invocationPermissionContext,
        invocationCategory,
        executionCwd,
        targetFilePath,
        terminationReason,
      );
      if (rationaleResumeContext?.started) {
        rationaleResumeContext.terminalizationAttempted = true;
        const terminalCommitted = await finishRationaleResume(
          rationaleResumeContext.started,
          false,
        );
        rationaleResumeContext.terminalized = terminalCommitted;
        if (!terminalCommitted) {
          callbacks?.onToolEnd?.(toolUse.name, RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT, true, meta, undefined, durationMs);
          completePluginAuthFailure(
            new Error(RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT),
          );
          return withRunTrust(withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT, is_error: true, durationMs }));
        }
        callbacks?.onToolEnd?.(toolUse.name, displayContent, true, meta, undefined, durationMs);
      }
      completePluginAuthFailure(new Error(content));
      outputArtifactDelivered = outputArtifact !== undefined;
      return withRunTrust(withHostShellExecutionPlan({ tool_use_id: toolUse.id, content, is_error: true, durationMs, ...(outputArtifact ? { outputArtifact } : {}) }));
    } catch (error) {
      completePluginAuthFailure(error);
      if (operationExecutionDomain && resolvedPluginOperation) {
        services.pluginOperationGrants.poisonDomain(operationExecutionDomain);
      }
      throw error;
    } finally {
      if (!outputArtifactDelivered) ownedOutputCapture?.abandon?.();
      releaseOperationLeaseAfterFinalBoundary();
    }
  }

  // The outcome is fixed here, before post hooks and the final audit await: a refusal stops a browser_execute run's
  // other calls now, and the result below reports it as the same refusal.
  const auditedPermissionResult = effectNoApprover
    ? effectAskRuleDenial ?? refusal(NO_APPROVER_MESSAGE, HOST_PROVENANCE)
    : permissionResult;
  const hostRefused = isError && (handlerRefused || sandboxBlock !== undefined || auditedPermissionResult?.decision === "deny");
  if (hostRefused) context.onBrowserActionRefused?.();

  try {
  // ── Step 7: PostHook + Feedback Merge ───────────
  if (!resolvedPluginOperation && !handlerAdmissionBlocked) {
    postFeedback = await services.hookRunner.runPostHooks({
      toolName: toolUse.name,
      toolInput: finalInput,
      toolOutput: content,
      isError,
    });
    scriptPost = await runScriptHook(
      services.scriptHookManager,
      "post",
      toolUse.name,
      source,
      invocationCategory,
      finalInput,
      sessionId,
      invocationPermissionContext,
      tool.mcpServerId,
      tool.pluginId,
      content,
      isError,
      tool.pluginGeneration !== undefined,
      abortSignal,
    );
    if (isError) {
      const failureHooks = await services.auditWriter.fireLifecycleEvent(
        "PostToolUseFailure",
        sessionId,
        invocationPermissionContext,
        {
          toolName: toolUse.name,
          errorMessage: content,
          durationMs: Date.now() - startTime,
        },
        abortSignal,
      );
      if (failureHooks.result?.decision === "deny" && failureHooks.result.results.length > 0) {
        content = `${content}\n\n[Script Hook Feedback]\n${failureHooks.result.reason}`;
      }
    }
  }

  const contentBeforeFeedback = content;
  // Extension and MCP servers judge their own input, and the browser tools refuse a field they do not have.
  const fieldNote = tool.source === "builtin" && !isCanonicalBrowserTool(tool) ? unknownFieldNote(tool, toolUse.input) : undefined;
  if (fieldNote !== undefined) content = withInputNote(tool, content, fieldNote);
  if (postFeedback) content = `${content}\n\n[Hook Feedback]\n${postFeedback}`;
  if (scriptPost.results.length > 0 && scriptPost.decision === "deny") {
    content = `${content}\n\n[Script Hook Feedback]\n${scriptPost.reason}`;
  }
  if (preResult.feedback) content = `${content}\n\n[Pre-Hook Note]\n${preResult.feedback}`;
  // Keep the snapshot and its existing output budget when hook diagnostics would displace it.
  if (!isError && toolUse.name === BROWSER_TOOL.snapshot && isCanonicalBrowserTool(tool)
    && content !== contentBeforeFeedback && trimOversizedToolResult(content, resultTokenCap).truncated) {
    content = contentBeforeFeedback;
  }

  // ── Step 7b: DLP 민감 데이터 마스킹 ────────────
  //
  // The tool_result content is part of the machine channel consumed by
  // the next LLM round. Do not mutate it with display/audit redactions:
  // user-provided operational data such as an email recipient must remain
  // available to later tools. DLP applies only to renderer callbacks and
  // audit entries.
  //
  // Those two surfaces are what `privacy.piiRedactEnabled` governs. With the
  // toggle off a credential still gets scrubbed — that is a security control,
  // not a preference — but the user's own email or phone number reaches the
  // display and the audit entry intact, and raises neither the warning nor the
  // `dlp_masked` audit note.
  let displayContent = content;
  const pii = isPiiRedactionEnabled();
  const dlpResult = maskExecutionOutput(content, settledToolDetail, pii);
  if (dlpResult.detections.length > 0) {
    displayContent = dlpResult.masked;
    logPermissionEvent("dlp_masked", { sessionId: permissionLogId(sessionId ?? "unknown", "session"), tool: permissionLogId(toolUse.name), correlationId: services.invocationTerminal.correlationId, detectionCount: dlpResult.detections.length });
  }

  // ── Step 8: Audit + Result (항상 실행) ──────────
  const durationMs = Date.now() - startTime;
  // Forensic hook chain on the success/post path: the pre hooks that allowed
  // this call plus the post hooks that ran after it. `undefined` when neither
  // fired (keeps non-hook rows clean). config-hook vs `.sh`-hook is now
  // distinguishable via each row's `source`.
  const successHookChain = mergeHookChains(
    hookChainFromDispatch("pre", context.scriptPre),
    hookChainFromDispatch("post", scriptPost),
    latePermissionHookChain,
  );
  await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, displayContent, isError, startTime, auditedPermissionResult, rateResult.remaining, invocationPermissionContext, invocationCategory, executionCwd, targetFilePath, terminationReason, successHookChain);
  if (rationaleResumeContext?.started) {
    rationaleResumeContext.terminalizationAttempted = true;
    const terminalCommitted = await finishRationaleResume(
      rationaleResumeContext.started,
      !isError && terminationReason === "ok",
    );
    rationaleResumeContext.terminalized = terminalCommitted;
    if (!terminalCommitted) {
      log.error("Rationale resume invocation terminal state CAS failed");
      callbacks?.onToolEnd?.(toolUse.name, RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT, true, meta, undefined, durationMs);
      completePluginAuthFailure(
        new Error(RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT),
      );
      return withRunTrust(withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: RATIONALE_TERMINAL_STATE_UNKNOWN_RESULT, is_error: true, durationMs }));
    }
  }
  if (pendingReadReceipt) {
    services.pluginOperationGrants.recordRead({
      ...pendingReadReceipt.principal,
      readTool: pendingReadReceipt.readTool,
      readOperation: pendingReadReceipt.readOperation,
    }, pendingReadReceipt.domainKey);
  }
  callbacks?.onToolEnd?.(
    toolUse.name,
    displayContent,
    isError,
    meta,
    uiPayload,
    durationMs,
  );

  if (!isError && terminationReason === "ok") {
    completePluginAuthSuccess(rawResult);
  } else {
    completePluginAuthFailure(new Error(content));
  }

  outputArtifactDelivered = outputArtifact !== undefined;
  const completedResult = withHostShellExecutionPlan({
    tool_use_id: toolUse.id,
    content,
    ...(isError && { is_error: true }),
    ...(hostRefused && { hostRefused: true }),
    ...(hostRefused && preflightRefusal !== undefined && content === preflightRefusal &&
      !image && !uiPayload && rawResult === undefined && !outputArtifact &&
      { refusedBeforeRun: true }),
    ...(uiPayload && { uiPayload }),
    ...(rawResult !== undefined && { rawResult }),
    ...(onlyFileReads && { onlyFileReads: true }),
    ...(!hostRefused && source === "builtin" && permissionResult.pipelineRequest?.tool.kind === "shell" && permissionResult.pipelineRequest.secretRead && { readSecretFile: true }),
    ...(image && { image }),
    ...(outputArtifact ? { outputArtifact } : {}),
    durationMs,
  });
  if (sandboxBlock !== undefined) attachSandboxBlock(completedResult, sandboxBlock);
  if (shellExecutableRefused) markShellExecutableRefusal(completedResult);
  return withRunTrust(completedResult);
  } catch (error) {
    completePluginAuthFailure(error);
    if (operationExecutionDomain && resolvedPluginOperation) {
      try {
        services.pluginOperationGrants.poisonDomain(operationExecutionDomain);
      } catch (poisonError) {
        log.error(
          "failed to poison governed operation domain after final boundary failure for %s: %s",
          toolUse.name,
          errorMessage(poisonError),
        );
      }
    }
    throw error;
  } finally {
    if (!outputArtifactDelivered) ownedOutputCapture?.abandon?.();
    releaseOperationLeaseAfterFinalBoundary();
  }
}

function headlessHostRuleRefusal(error: HeadlessHostRuleRequiredError): PermissionCheckResult {
  return { ...refusal(error.message, RULE_PROVENANCE), reasonCode: error.reasonCode };
}
