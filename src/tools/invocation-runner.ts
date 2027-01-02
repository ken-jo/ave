import { contentOfCall, floorFromFileReads } from "../shared/turn-content.js";
import { beganUnseen, nobodyToAsk, startedOnCommandLine } from "../shared/turn-start.js";
import { decorateToolResult } from "../engine/turn/trust-origin.js";
import type { ApprovalPort } from "../permissions/approval-gate.js";
import { prepareWindowsNativeInvocation } from "../permissions/windows-native-invocation.js";
import type { CommandRoute } from "../shared/agent-observation.js";
import { observeRefusedShellCommand } from "./agent-terminal-observation.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { commitTerminalRow, type TerminalDenialLifecycle, type TerminalDenyKind } from "./invocation-ledger.js";
import { unansweredNotice, unansweredRefusal } from "./headless-denial-notice.js";
import { isDirectRuleAsk, isNoApproverDenial, isProjectFileEdit, otherPrincipalFloor, permissionFloorCode } from "../permissions/decision-pipeline.js";
import { mcpIsolationCardFact } from "./pipeline/mcp-isolation-card-fact.js";
import { approvalCardRuleVerdict, classifyApprovalRuleVerdict } from "./pipeline/approval-memory-skip.js";
import { resolveOwnerPluginSandboxRoot } from "../plugins/plugin-storage-layout.js";
import { ownerAway, sessionAuthorityWithheld } from "../shared/turn-extension-policy.js";
import { bindPendingAnswerRequest, openPendingAnswerCard, personAnswerStands, saveStandingAnswerRule, spendStandingAnswer, toolUseAction, type StandingAnswer, type StandingAnswerUse } from "../permissions/pending-answer-policy.js";
import { agentBrowserScopeOf, browserApprovalCardFacts, browserExactOriginAdmissionDenial, isBrowserActionTool, userOwnedBrowserScopeOf } from "./browser-tools.js";
import { userOwnedSurfaceCardFacts, resolveUserOwnedSurfaceApproval as resolveSurfaceApproval } from "./pipeline/user-owned-surface.js";
import { issueReplayRootBinding } from "../permissions/reviewer/replay-root-binding.js";
import { makeRecentlyDeniedInvocationRef } from "../permissions/reviewer/recently-denied-replay.js";
import { sandboxBlockForResult } from "../shared/sandbox-block.js";
import { isShellExecutableRefusal } from "./shell-executable-guard.js";
import { basename, dirname, isAbsolute, join } from "node:path";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { selectDeclaredPathValues } from "../shared/dotted-field-value.js";
import { isConfinedHostShellExecution, isOrdinaryHostShellPlan, isWindowsContainerShell } from "../permissions/host-shell-execution-plan.js";
import { isVerifiedGitBashReadPlan } from "../shared/unsandboxed-shell-ask.js";
import { dispatchReviewerForHeadless, dispatchReviewerForInteractiveAuto } from "./pipeline/reviewer-dispatch.js";
import { criticalDeleteTargetFor } from "../permissions/sensitive-paths.js";
import { windowsObligationsApply, withWindowsShellDirectory } from "../permissions/admitted-obligation.js";
import { assertWindowsTarget, fileTargetSealFailureKey, observeWindowsTarget, sealReadTargets, sealsHold, TargetIdentityChangedError, type TargetSeal } from "../permissions/target-seal.js";
import { fileIdentityKey, type FileIdentity } from "../lib/file-identity.js";
import { hookChainFromDispatch } from "./pipeline/audit-entries.js";
import { runScriptHook, scriptHookRefusal } from "./invocation-services.js";
import { HookInputMutationRequest, attachHookControlContext, hookInfluenceContext, type HookInfluenceScope } from "../hooks/hook-influence.js";
import { canReadVerifiedShellPaths } from "./shell-path-policy.js";
import { powerShellProgramRefusal } from "../permissions/rules/powershell-exfiltration.js";
import type { VerifiedReadPath } from "../permissions/rules/verified-read-inputs.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { hostTerminalApprovalFacts } from "./pipeline/host-terminal-approval.js";
import { checkpointMutationIdentity, isCodeCheckpointAvailable, withRequiredCodeCheckpoint } from "../memory/code-checkpoints.js";
import { resolveToolPathForPermission } from "../shared/tool-path-resolution.js";
import { areProjectWriteTargetsInside } from "./project-write-scope.js";
import { areProjectReadTargetsClear, isTaintedProjectReadExempt } from "./tainted-project-read.js";
import type { ConversationShellRouteSelection } from "../permissions/conversation-shell-route-store.js";
import { assertIssuedConversationShellRoute, ConversationShellRouteChangedError } from "../permissions/host-shell-execution-plan-issuance.js";
import { hasVerifiedHostRead, prepareVerifiedShellCommand, requiresVerifiedHostReadDecision, type VerifiedShellCommand } from "../permissions/verified-shell-command.js";
import { isPowerShellStartupPinned } from "../shared/powershell-startup-policy.js";
import { withHostCdFaults } from "../shared/shell-execution.js";
import { takeWaitingShell } from "./waiting-shells.js";
import { hostShellAnalysisFacts, prepareShellInvocation, preparedShellFacts, bindPreparedShellExecutableReadPaths, disposePreparedShellInvocation, type PreparedShellInvocation } from "./prepared-shell-invocation.js";
import { resolveHostShellWorkingDirectory } from "../permissions/host-shell-execution-permit.js";
import { discoverEnclosingRepository } from "../permissions/enclosing-repository-discovery.js";
import { randomUUID } from "node:crypto";
import { isStagedTurnSource } from "../shared/staged-origins.js";
import { admitLocalRoute, localFs, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { localDriveAlias } from "../shared/shell-native-path.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { Tool } from "./base.js";
import type { HookRunner } from "../hooks/hook-runner.js";
import { isModelExposedTool } from "./base.js";
import {
  isCanonicalBashTool,
  isCanonicalBrokerLifecycleTool,
  isCanonicalPowerShellTool,
  findPowerShellCommandPathViolation,
  findPowerShellAstPathViolationInDecision,
  containedPreCardParseWanted,
  prepareContainedPowerShellVariableRead,
  containedVariableOperandViolation,
  parsePowerShellAstBeforeCard,
  type PreCardPowerShellParse,
  type RunningPowerShellParse,
  validatePowerShellCommandStructure,
} from "./shell-tools.js";
import { containedCommandLengthRefusal } from "./contained-command-length.js";
import { isCanonicalTerminalRunTool, terminalCommandScopeOf, type HostTerminalCommandScope } from "./terminal-run.js";
import { normalizeMcpResourceReadInput } from "./mcp-resource-tools.js";
import {
  isCanonicalFileTool,
  normalizeCanonicalFileToolInput,
  withProjectWriteRoots,
  isFileCopyCheckpointSupported,
} from "./file-tools.js";
import { extractShellCommands } from "../shared/shell-command-fields.js";
import type { ShellPathPolicyViolation } from "./shell-path-policy.js";
import { isShellExecutionAnalysisLimit } from "../permissions/rules/shell-floor-policy.js";
// Effective invocation-origin SoT (AsyncLocalStorage). The plugin-surface executor
// enters a `runWithInvocationOrigin` frame for every card/panel/plugin call, so this
// is defined ("mcp-app" | "ui" | "plugin") ONLY on that path; the model's main-loop
// executor runs in no frame → `undefined`. That is the one signal separating a
// governed card/panel invocation from the model lane. Leaf module (imports
// only node:async_hooks) — no cycle.
import { currentInvocationOrigin } from "../plugins/runtime/origin-chain.js";
import type {
  ToolSource,
  TrustLevel,
  ToolCategory,
} from "./types.js";
import { ToolUnavailableError, trustFromSource } from "./types.js";
import { PermissionManager, requiredTier, type PermissionCheckContext, type PermissionCheckResult } from "../permissions/permission-manager.js";
import { registeredUnattendedStageOf, reportUnattendedDenial, unattendedStageOf } from "../permissions/unattended-lane-registry.js";
import {
  isRemoteConnection, isRemoteControllerBoundToSession,
  isRemoteUserOrigin,
  isOwnComputerJob,
  remoteControllerOriginOf,
} from "../shared/chat-origin.js";
import {
  ApprovalPersistenceError,
  assertApprovalPersistenceCurrent,
  invocationApprovalPersistenceGuard,
  refreshApprovalPersistence,
} from "../permissions/approval-persistence-guard.js";
import { isRationaleEligible, RationaleHumanApprovalDeniedError } from "./pipeline/rationale-control.js";
import { admitApprovalAnswer, answeredApprovalProvenance, approvalReasonFields, approvalTargetFor, approvalTargetAbsence, HOST_PROVENANCE, isAnsweredApprovalDenial, isHostApprovalCancelledDecision, isHostApprovalRejectedDecision, provenanceTrustOrigin, RULE_PROVENANCE, type ApprovalDecision, type DecisionProvenance } from "../permissions/approval-gate.js";
import { isExtensionSwitchedOffAbort } from "../shared/extension-switched-off-abort.js";
import { answeredPermission, approvalFailureOutcome as getApprovalFailureOutcome, extensionSwitchedOffRefusal, hostRefusalOfApproval, hostShutdownDenial, isSelectedRefusal, refusal, userAbortRefusal } from "./pipeline/approval-outcome.js";
import {
  buildPermissionEvaluationContext,
  type PermissionEvaluationContext,
} from "../permissions/evaluation-context.js";
import { canonicalizePathForMatch, caseFoldForMatch, createProjectMembership, foldCanonicalPathSeparators, resolvePathForPolicy } from "../permissions/sensitive-paths.js";
import { resolveShellFilesystemPath } from "../shared/shell-filesystem-path.js";
import {
  sanitizeAllowedDirectories,
  buildAllowedScope,
  buildRuntimeAllowedDirectories,
  directoryKey,
  isFilesystemRootPath,
  localFilesystemRootKey,
  writesFilesystemRoot,
  isPathAllowed,
  pickClosestParent,
  validateDirectoryAddition,
} from "../permissions/allowed-directories.js";
import {
  dispatchPermissionDirCommand,
  type PermissionDirectoryLifecycle,
} from "../permissions/permission-slash.js";
import type { HookResult, ToolExecutionAuditMetadata } from "./pipeline/permission-decision.js";
import type { EffectLedger } from "../permissions/effect-ledger.js";
import { currentToolExecutionCwd, runWithToolExecutionCwd } from "./execution-context.js";
import { withShellSessionCwd } from "./shell-session-cwd.js";
import {
  getHostShellExecutionPlan,
  isWindowsShellRoutePending,
  waitForShellRouteSettled,
  resolveReviewerSandboxCapability,
  type DisposableSubstrate,
} from "../permissions/sandbox-capability.js";
import {
  getHostShellExecutionPlanAuditProjection,
  blockedShellPlanDenial,
  parseHostShellExecutionInput,
  requiresExplicitHostShellApproval,
  requiresUnsandboxedShellAsk,
  type HostShellExecutionPlan,
  type HostShellExecutionPlanAuditProjection,
} from "../permissions/host-shell-execution-plan.js";
import {
  isBrokerGuestRoutePlan,
  isDisposablePathPolicyRelaxation,
  getExecutionGrantCorrelationAuthority,
  type DisposablePathPolicyRelaxation,
  type ExecutionGrant,
  type ExecutionPlan,
  type ExecutionPlanAuditProjection,
} from "../permissions/execution-router.js";
import type { BrokeredWorkloadCapability } from "../workload/runtime.js";
import {
  buildHostShellExecutionPermitBinding,
  canonicalizeHostShellAllowedDirectories,
  createShellApprovalDirectory,
  type HostShellExecutionPermitBinding,
  type ShellApprovalDirectory,
} from "../permissions/host-shell-execution-permit.js";
import { createLogger } from "../lib/logger.js";
import { aveHome, AveHomeConfigurationRefusedWriteError, isAveHomeConfigurationRefused } from "../shared/ave-home.js";
import { t } from "../i18n/index.js";
// ── Pipeline units — behavior-preserving extractions.
// This runner owns preparation/path policy and composes the extracted
// LOW/MEDIUM-risk helpers. Authorization and execution/finalization are
// delegated to their named stages below.
import { extractTargetFilePaths, isRecursiveCopyRefusal, shellPathPolicyViolation, withPathFieldDefaults } from "./pipeline/path-extraction.js";
import { withHostRouteRequirement } from "./host-route-requirement.js";
import { canonicalFileMoves, canonicalFilePathEffect, scopedRuleSubjectFor } from "./pipeline/scoped-rule-subject.js";
import { hasShellCommandArgument } from "../shared/shell-command-fields.js";
import { buildApprovalPurposeSuggestion } from "./pipeline/approval-purpose.js";
import { pluginTurnScopeTarget } from "./pipeline/plugin-turn-scope.js";
import {
  approvalIdentityFor,
  ARGS_APPROVAL_MEMORY,
  emitToolStart,
} from "./pipeline/display-mask.js";
import {
  auditSafeToolInput,
  AuditWriter,
} from "./pipeline/audit-writer.js";
// ── Per-invocation mutable-state contract + initial-state factory + the
// self-contained user-abort helper. The two SECURITY-CRITICAL sandbox
// filesystem-containment relaxation blocks stay together in
// invocation-authorization.ts. The shared initial state and abort terminal
// live in invocation-context.ts.
import { createInvocationContext, returnUserAbort } from "./pipeline/invocation-context.js";
import { deniedCallKey, deniedEarlierInTurn, noteDeniedInTurn, noteUnansweredInTurn } from "./pipeline/turn-denials.js";
import type { RationaleHostRuntime } from "./pipeline/rationale-orchestrator.js";
import type { RationaleExecutorControlOutcome } from "./pipeline/rationale-pr1-contract.js";
import {
  approvalCacheKeyIdentity,
  canonicalStringify,
  lookupUserDecision,
  UserApprovalStoreCorruptError,
} from "../permissions/user-approval-store.js";
import type { ApprovalMemory } from "../shared/permissions-events.js";
import type { SealedRationaleResumeRequest } from "./pipeline/rationale-resume-contract.js";
import {
  type AuthorizedRationaleResume,
  type PreparedRationaleResume,
  type RationaleResumeHostRuntime,
  type StartedRationaleResume,
} from "./pipeline/rationale-resume-runner.js";
import {
  type ExecuteOptions,
  type ToolCallMeta,
  type ToolPermissionContext,
  type ToolResult,
  type ToolUseBlock,
} from "./executor-contract.js";
import {
  resolveEnforcedCategory,
  type InvocationRunnerServices,
} from "./invocation-services.js";
import {
  authorizeToolInvocation,
  type AuthorizationStageContext,
} from "./invocation-authorization.js";
import { executeAuthorizedToolInvocation, type ExecutionStageContext } from "./invocation-execution.js";
import {
  resolvePluginOperation,
  type ResolvedPluginOperation,
} from "./plugin-operation-governance.js";
import type { PluginOperationPrincipal } from "../permissions/plugin-operation-grant.js";
import type { HostPluginGenerationState } from "../plugins/plugin-host-generation.js";
import type { PluginGenerationLease } from "../plugins/plugin-generation-coordinator.js";
import { errorMessage } from "../shared/error-message.js";
import { isRecord } from "../shared/is-record.js";

const log = createLogger("executor");

/** Host shutdown closed plugin generation admission; the runtime rejects with this code, and no policy decided the refusal. */
function endedByPluginRuntimeShutdown(error: unknown): boolean {
  return isRecord(error) && error.code === "plugin-runtime-shutdown";
}

function containedDynamicPathReason({ reason, candidate }: ShellPathPolicyViolation): string {
  const named = candidate === undefined || reason.includes(candidate) ? reason : `${reason}: ${candidate}`;
  // Path advice fits only a path operand; a count, pattern, filter or command name needs a literal value.
  if (!/path argument|pipeline path/u.test(reason)) return `${named}. Use a literal value instead.`;
  return `${named}. Use a literal path, or pipe the item into the command (for example Get-ChildItem -Filter *.csv | Select-Object -First 1 | Get-Content).`;
}

/**
 * At most this many authorized directories are named in a denial message. A
 * session can hold a long grant list, and the message is read by a model whose
 * budget the enumeration would otherwise eat.
 */
const DENIAL_GUIDANCE_DIRECTORY_LIMIT = 8;
/** Paths one shell call may ask for. Real commands name a few; this only ends a check that never settles. */
const MAX_PATH_QUESTIONS_PER_CALL = 64;

/**
 * Rule id stamped on the Layer 1 audit row for a read admitted outside the
 * authorized directories.
 *
 * Same `<control>/<verdict>` shape as the denial rule ids
 * (`allowed-directories/denied`, `shell-path-policy/sandbox-boundary`) so a log
 * reader filters allow and deny rows of the same control the same way. It names
 * the RULE, not the setting: `blockReadsOutsideWorkingDirectories` being off is
 * why the rule applies, and a row that named the setting would read as a
 * configuration dump rather than a decision.
 */
const READ_ANYWHERE_AUDIT_RULE = "path-scope/read-anywhere";

/**
 * The sentences appended to every host policy refusal — the four bracketed
 * block kinds (`Directory policy blocked`, `Shell path policy blocked`,
 * `Bash AST blocked`, `Sensitive path blocked`) plus the headless directory
 * hold, which denies for the same reason without a person in the loop.
 *
 * WHY ONE FORMATTER. All five arrive at the model as an ordinary `isError`
 * tool result, indistinguishable from a command that simply failed. Read that
 * way they invite the one response that cannot work: rewrite the command and
 * run it again. A refusal has to say three things a failure does not — WHAT was
 * judged, whether a retry can change the answer, and what would be allowed
 * instead — and it has to say them the same way every time, or the model learns
 * the shape of one message and misreads the other four.
 *
 * The bracketed prefix stays on the caller's side: downstream parsers key on
 * it, and this only ever appends.
 *
 * @param rule       Stable identifier of the rule that refused, e.g.
 *                   `shell-path-policy/sandbox-boundary`.
 * @param operand    The token or path actually judged, when the rule named one.
 * @param retry      `never` for a decision no repetition can change; `grant`
 *                   when a human authorization would change it.
 */
export function buildPolicyDenialGuidance(input: {
  rule: string;
  operand?: string;
  retry: "never" | "grant";
  alternative: PolicyDenialAlternative;
  allowedDirectories: readonly string[];
  filesystemRootReference?: boolean;
  /**
   * Say, on a scope refusal, that only writes and execution are confined.
   *
   * Without it the directory list reads as the answer to "what may I touch",
   * and a model that just had a write refused concludes it cannot read out
   * there either — so it stops issuing the wide reads the host does admit. Set
   * only where the refusal was a scope verdict and reads are in fact unfenced;
   * saying it while `blockReadsOutsideWorkingDirectories` is on would be false.
   */
  readsUnfenced?: boolean;
}): string {
  const sentences: string[] = [];
  sentences.push(
    input.operand === undefined || input.operand.length === 0
      ? t("be_executor.denialJudgedRule", { rule: input.rule })
      : t("be_executor.denialJudgedOperand", { operand: input.operand, rule: input.rule }),
  );
  sentences.push(
    input.retry === "never"
      ? t("be_executor.denialRetryNever")
      : t("be_executor.denialRetryNeedsGrant"),
  );
  if (input.filesystemRootReference) {
    sentences.push(t("be_executor.denialFilesystemRoot"));
  }
  if (input.alternative === "restructure-command") {
    sentences.push(t("be_executor.denialRestructureCommand"));
  } else if (input.alternative === "path-never-readable") {
    sentences.push(t("be_executor.denialSensitivePathPermanent"));
  } else {
    const named = input.allowedDirectories.slice(0, DENIAL_GUIDANCE_DIRECTORY_LIMIT);
    const remaining = input.allowedDirectories.length - named.length;
    sentences.push(
      named.length === 0
        ? t("be_executor.denialNoAllowedDirectories")
        : t("be_executor.denialAllowedDirectories", {
            directories: remaining > 0 ? `${named.join(", ")}, …(+${remaining})` : named.join(", "),
          }),
    );
    if (input.readsUnfenced) {
      sentences.push(t("be_executor.denialReadsNotConfined"));
    }
  }
  return ` ${sentences.join(" ")}`;
}

/**
 * What the model could legitimately do instead — the sentence that closes a
 * denial.
 *
 * Naming the authorized directories only helps when the refusal was ABOUT
 * scope. Appending it to a structural refusal ("this command shape is not
 * allowed") or to a Layer-0 sensitive path invites the retry that cannot work:
 * re-issuing `rm -rf` under an authorized directory is still `rm -rf`, and no
 * grant ever makes a protected path readable. Those two get sentences that say
 * what would actually change the answer.
 */
type PolicyDenialAlternative =
  /** The refusal was about scope: a path under an authorized directory works. */
  | "retarget-under-authorized-directory"
  /** The command's shape was refused; a different target changes nothing. */
  | "restructure-command"
  /** A Layer-0 protected path; no authorization makes it readable. */
  | "path-never-readable";

type AuditToolCallArgs = Parameters<AuditWriter["auditToolCall"]>;
type AuditPermissionAskArgs = Parameters<AuditWriter["auditPermissionAsk"]>;

function resolveInvocationCategory(
  tool: Tool,
  finalInput: Record<string, unknown>,
  sessionId: string | undefined,
): ToolCategory {
  return tool.categoryForInput?.(finalInput, sessionId === undefined ? {} : { sessionId }) ?? tool.category;
}

export interface RationaleBatchExecutionContext {
  runtime: RationaleHostRuntime;
  batchId: string;
  originalToolUseIds: readonly string[];
  completedToolUseIds: readonly string[];
}

export interface RationaleRequiredExecuteOneOutcome {
  outcome: "rationale-required";
  control: RationaleExecutorControlOutcome;
}

export interface RationaleResumeExecutionContext {
  request: SealedRationaleResumeRequest;
  runtime?: RationaleResumeHostRuntime;
  prepared?: PreparedRationaleResume;
  authorized?: AuthorizedRationaleResume;
  started?: StartedRationaleResume;
  terminalizationAttempted?: boolean;
  terminalized?: boolean;
}

export interface HostTerminalReapproval {
  input: Record<string, unknown>;
  scope: HostTerminalCommandScope;
  backend: string;
  policyEpoch: string;
  executionCwd: string;
}

export async function runToolInvocation(
  services: InvocationRunnerServices,
  toolUse: ToolUseBlock,
  groupId: string,
  displayOrder: number,
  opts: ExecuteOptions = {},
  rationaleBatchContext?: RationaleBatchExecutionContext,
  rationaleResumeContext?: RationaleResumeExecutionContext,
  hostTerminalReapproval?: HostTerminalReapproval,
  onHostTerminalReapproval?: (reapproval: HostTerminalReapproval) => void,
): Promise<ToolResult | RationaleRequiredExecuteOneOutcome> {
  const influence: HookInfluenceScope = { context: [] };
  const { context } = influence;
  const parentInfluence = hookInfluenceContext.getStore();
  const appendContext = (content: string): string => context.length ? `${content}\n\n${context.map(({ text }) => text).join("\n\n")}` : content;
  const fromOutside = () => influence.outside ? { outsideText: true as const } : {};
  const callbacks = opts.callbacks && {
    ...opts.callbacks,
    onToolEnd: (...args: Parameters<NonNullable<typeof opts.callbacks.onToolEnd>>) => {
      args[1] = appendContext(args[1]);
      opts.callbacks?.onToolEnd?.(...args);
    },
  };
  /** An input that a hook from outside changed is judged like one after any other content from outside. */
  const withOutsideInput = (at: ToolPermissionContext | undefined) => at?.content && mutations > 0 && influence.outside
    ? { permissionContext: { ...at, content: { ...at.content, external: true } } } : {};
  const startedAt = Date.now();
  let mutations = 0;
  return runWithToolExecutionCwd(opts.executionCwd ?? currentToolExecutionCwd() ?? process.cwd(), () => hookInfluenceContext.run(influence, async () => {
    let current = toolUse;
    while (true) {
      try {
        const result = await runToolInvocationAttempt(services, toolUse, current, groupId, displayOrder,
          { ...opts, ...withOutsideInput(opts.permissionContext), callbacks }, rationaleBatchContext, rationaleResumeContext, hostTerminalReapproval,
          hostTerminalReapproval === undefined && rationaleResumeContext === undefined
            ? onHostTerminalReapproval : undefined);
        if ("content" in result) {
          return decorateToolResult(result, { content: appendContext(result.content), ...fromOutside() });
        }
        attachHookControlContext(result.control.control, context);
        if (influence.outside && parentInfluence) {
          parentInfluence.outside = true;
          parentInfluence.onOutside?.();
        }
        for (const added of context) {
          const { text } = added;
          if (parentInfluence && !parentInfluence.context.some((known) => known.text === text)) {
            parentInfluence.context.push(added);
            parentInfluence.onContext?.(added);
          } else if (!parentInfluence) {
            opts.callbacks?.onToolOutput?.(toolUse.name, text, { groupId, toolUseId: toolUse.id, displayOrder });
          }
        }
        return result;
      } catch (error) {
        if (error instanceof ConversationShellRouteChangedError) continue;
        if (!(error instanceof HookInputMutationRequest)) throw error;
        const denied = mutations >= 3 || rationaleResumeContext !== undefined || opts.pluginAuthLifecycle !== undefined ||
          hostTerminalReapproval !== undefined;
        const reason = denied ? "Hook input mutation could not safely restart permission classification" : "Hook input changed; restarting the full permission decision";
        const hookChain = error.hooks.flatMap((result) => hookChainFromDispatch(result.hookType === "perm" ? "perm" : "pre", {
          decision: result.decision, reason: result.reason, results: [result],
        }) ?? []);
        if (!denied) {
          logPermissionEvent("hook_input_reclassified", { sessionId: permissionLogId(opts.sessionId ?? "unknown", "session"), correlationId: services.invocationTerminal.correlationId, tool: permissionLogId(toolUse.name), hookCount: hookChain.length });
        } else {
          const common = { auditId: randomUUID(), ts: new Date().toISOString(), toolUseId: toolUse.id,
            trustOrigin: provenanceTrustOrigin(RULE_PROVENANCE, "deny", opts.permissionContext?.trustOrigin ?? "unknown" as const), tool: toolUse.name,
            source: (opts.browserAction ?? services.toolRegistry.findByName(toolUse.name))?.source ?? "builtin" as const,
            category: (opts.browserAction ?? services.toolRegistry.findByName(toolUse.name))?.category ?? "meta" as const, hookChain };
          await commitTerminalRow(services.invocationTerminal, (row) => {
            const written = row({ entry: { ...common, decision: "deny", denyReasons: [{ reason, source: "hook-input-mutation" }] }, kind: "denied" });
            // Claimed as a refusal: a browser_execute run stops its other calls before the row's write awaits.
            if (services.invocationTerminal.denyKind === "denied") opts.onBrowserActionRefused?.();
            return written;
          });
        }
        if (denied) {
          const result: ToolResult = { tool_use_id: toolUse.id, content: appendContext(reason), ...fromOutside(), is_error: true, hostRefused: true, durationMs: Date.now() - startedAt };
          opts.callbacks?.onToolEnd?.(toolUse.name, result.content, true, { groupId, toolUseId: toolUse.id, displayOrder }, undefined, result.durationMs);
          return result;
        }
        mutations += 1;
        current = { ...toolUse, input: structuredClone(error.input) };
      }
    }
  }));
}

async function runToolInvocationAttempt(
  services: InvocationRunnerServices,
    originalToolUse: ToolUseBlock,
    toolUse: ToolUseBlock,
    groupId: string,
    displayOrder: number,
    opts: ExecuteOptions = {},
    rationaleBatchContext?: RationaleBatchExecutionContext,
    rationaleResumeContext?: RationaleResumeExecutionContext,
    hostTerminalReapproval?: HostTerminalReapproval,
    onHostTerminalReapproval?: (request: HostTerminalReapproval) => void,
  ): Promise<ToolResult | RationaleRequiredExecuteOneOutcome> {
    const {
      callbacks,
      sessionId,
      overlayTriggerOrigin,
      spawnDepth,
      stageSubAgents,
      memoryIncludeUnscoped,
      turnMessageId,
      memoryWriteTainted,
      memoryExternalToolResult,
      earlierOutsideContent,
      supportsA2AParentDelivery,
      approvalReasonPrefix,
      abortSignal: callerAbortSignal,
      a2aCausalContext,
      toolResultChunkReader,
      checkToolResult,
      toolResultTokenCap,
      toolOutputCaptureFactory,
      permissionContext: providedPermissionContext,
      executionCwd: requestedExecutionCwd,
      pluginAuthLifecycle,
    } = opts;
    let abortSignal = callerAbortSignal;
    const permissionContext = providedPermissionContext && services.approvalGate === undefined
      ? { ...providedPermissionContext, approvalSurface: "unavailable" as const }
      : providedPermissionContext;
    const startTime = Date.now();
    const executionCwd =
      requestedExecutionCwd ?? currentToolExecutionCwd() ?? process.cwd();
    const meta: ToolCallMeta = { groupId, toolUseId: toolUse.id, displayOrder };
    let permissionResult: PermissionCheckResult | undefined;
    let source: ToolSource = "builtin";
    let trust: TrustLevel = "high";
    let conversationRouteSelection: ConversationShellRouteSelection | undefined;
    let preparedShellInvocation: PreparedShellInvocation | undefined;
    let preCardPowerShellParse: PreCardPowerShellParse | undefined;
    let runningPowerShellParse: RunningPowerShellParse | undefined;
    let releasePowerShellReadPolicy: (() => void) | undefined;
    let shellApprovalDirectory: ShellApprovalDirectory | undefined;
    let verifiedShellCommand: VerifiedShellCommand | undefined;
    let commandRoute: CommandRoute | undefined;
    let hostShellExecutionPlanAudit: HostShellExecutionPlanAuditProjection | undefined;
    let executionRouteAudit: ExecutionPlanAuditProjection | undefined;
    let executionRoutePlan: ExecutionPlan | undefined;
    // Relaxations of the current route plan; the permission decision and grant issuance both read them.
    let executionRoutePathPolicyRelaxations: readonly DisposablePathPolicyRelaxation[] | undefined;
    let executionRouteGrant: ExecutionGrant | undefined;
    let finalizeExecutionRouteGrant:
      | (() => Promise<ExecutionGrant | undefined>)
      | undefined;
    let executionRouteRequirementKind: "dynamic-path" | "recursive-traversal" | undefined;
    let brokeredFileRouteSelected = false;
    let brokeredFileCapability: BrokeredWorkloadCapability | undefined;
    let normalizedCanonicalFileInput: unknown;
    let governedTool = false;
    const withHostShellExecutionPlan = (result: ToolResult): ToolResult =>
      hostShellExecutionPlanAudit === undefined
        ? result
        : { ...result, executionPlan: hostShellExecutionPlanAudit };
    const currentAuditMetadata = (
      input: Record<string, unknown> = toolUse.input,
    ): ToolExecutionAuditMetadata => ({
      toolUseId: toolUse.id,
      correlationId: services.invocationTerminal.correlationId,
      ...(services.invocationTerminal.attempt > 1 ? { attempt: services.invocationTerminal.attempt } : {}),
      ...(hostShellExecutionPlanAudit !== undefined
        ? { executionPlan: hostShellExecutionPlanAudit }
        : {}),
      ...(executionRouteAudit !== undefined
        ? { executionRoute: executionRouteAudit }
        : {}),
      ...(executionRouteGrant === undefined
        ? {}
        : (() => {
            const authority = getExecutionGrantCorrelationAuthority(executionRouteGrant);
            return authority === undefined
              ? {}
              : {
                  workloadBrokerCorrelation: Object.freeze({
                    version: "ave-workload-correlation/v1" as const,
                    kind: "tool-invocation" as const,
                    toolUseId: authority.toolUseId,
                    toolName: authority.toolName,
                    operation: authority.operation,
                    grant: authority.grant,
                  }),
                };
          })()),
      ...(governedTool
        ? {
            governedOperation:
              typeof input.operation === "string" ? input.operation : null,
          }
        : {}),
    });
    const observeShellRefusal = (input: Record<string, unknown>, kind: TerminalDenyKind): void => {
      if (commandRoute === undefined) return;
      const shell = parseHostShellExecutionInput(input);
      if (shell === undefined) return;
      try {
        observeRefusedShellCommand(sessionId, toolUse.id, {
          command: shell.command, cwd: isBrokerGuestRoutePlan(executionRoutePlan)
            ? executionRoutePlan.cwd : resolveHostShellWorkingDirectory(executionCwd, shell.cwd),
        }, commandRoute, kind === "cancelled" ? "cancelled-before-start" : "denied");
      } catch (error) {
        log.warn("refused shell observation failed: %s", errorMessage(error));
      }
    };
    let denialRecorded = false;
    // A deny row this invocation writes while returning a plain error rather than a host refusal.
    let denialIsNotRefusal = false;
    // The invocation's own row writers, one per kind a deny row records: its permission denials, and the
    // cancellations (a user abort or the host's stop of a call no permission refused).
    const auditToolCallAs = (kind: TerminalDenyKind) => async (...args: AuditToolCallArgs): Promise<void> => {
      args[16] = currentAuditMetadata(args[4]);
      // The row is claimed and enqueued before anything else awaits; a refused claim (a late resume after the host
      // wrote the row, or a closed sink) resolves without writing.
      const terminal = services.invocationTerminal;
      const before = terminal.state;
      const written = commitTerminalRow(terminal, (row) => {
        args[17] = { row, kind };
        return services.auditWriter.auditToolCall(...args);
      });
      if (before !== "open" || terminal.state === "open") return written;
      written.catch(() => {});
      const denied = args[8];
      // The refusal is decided once its row is claimed: a browser_execute run stops its other calls now, before the
      // awaits below (Recently denied history), so a sibling approved while they run never acts. The refused result
      // follows. For a browser action, a denied, erroring row is the refusal its result reports as hostRefused.
      if (terminal.denyKind === "denied" && denied?.decision === "deny" && args[6] === true && !denialIsNotRefusal) {
        opts.onBrowserActionRefused?.();
      }
      if (terminal.denyKind !== undefined && args[14] !== "user-abort" && args[14] !== "host-shutdown") {
        observeShellRefusal(args[4], terminal.denyKind);
      }
      const history = services.permissionManager?.getRecentlyDenied();
      if (terminal.denyKind === "denied" && denied?.decision === "deny" && history && !denialRecorded) {
        denialRecorded = true;
        try { await recordRecentlyDenied(history, denied, args); } catch (error) {
          log.warn("recently denied history failed for %s: %s", toolUse.name, errorMessage(error));
        }
      }
      return written;
    };
    const auditCurrentToolCall = auditToolCallAs("denied");
    const auditCancelledToolCall = auditToolCallAs("cancelled");
    const recordRecentlyDenied = async (
      history: NonNullable<ReturnType<NonNullable<InvocationRunnerServices["permissionManager"]>["getRecentlyDenied"]>>,
      denied: PermissionCheckResult,
      args: AuditToolCallArgs,
    ): Promise<void> => {
      const registeredTool = services.toolRegistry.findByName(toolUse.name);
      const fromOtherController = permissionContext?.remoteControllerAuthority !== undefined && !isRemoteConnection(permissionContext.remoteControllerAuthority);
      const invocationRef = denied.reasonCode !== "drive-root-delete" && registeredTool && permissionContext?.trustOrigin && makeRecentlyDeniedInvocationRef(toolUse.input, {
        cwd: executionCwd, toolUseId: toolUse.id,
        pluginId: registeredTool.pluginId, mcpServerId: registeredTool.mcpServerId,
        replayOrigin: { trustOrigin: permissionContext.trustOrigin, remoteController: fromOtherController,
          otherPrincipal: permissionContext.otherPrincipal === true || approvalReasonPrefix !== undefined || permissionContext.floor?.code === "other-principal" || isStagedTurnSource(overlayTriggerOrigin),
          ...(isStagedTurnSource(overlayTriggerOrigin) ? { overlayTriggerOrigin: overlayTriggerOrigin! } : {}),
        },
      });
      const inputSnapshot = invocationRef ? structuredClone(toolUse.input) : undefined;
      await history.append({
        sessionId, toolName: toolUse.name, source: args[2], category: meta.category ?? "write",
        inputSummary: JSON.stringify(auditSafeToolInput(args[4], currentAuditMetadata(args[4]))), reason: denied.reason,
        ...(invocationRef ? { invocationRef } : {}),
        ...(inputSnapshot && invocationRef ? { rerun: async () => {
          const replayRootBinding = issueReplayRootBinding(executionCwd, invocationRef.rootDigest);
          if (!replayRootBinding) throw new Error("The replay project root changed");
          const result = await services.executeReplay({ ...toolUse, id: randomUUID(), input: structuredClone(inputSnapshot) }, {
            sessionId, executionCwd, replayRootBinding, approvalReasonPrefix,
            ...(invocationRef.replayOrigin!.overlayTriggerOrigin === undefined ? {} : { overlayTriggerOrigin: invocationRef.replayOrigin!.overlayTriggerOrigin }),
            permissionContext: { ...permissionContext!,
              // The person at this computer runs it again; the owner's connection that sent it may have ended.
              ...(fromOtherController ? {} : { remoteControllerAuthority: undefined }), trustOrigin: invocationRef.replayOrigin!.trustOrigin, otherPrincipal: invocationRef.replayOrigin!.otherPrincipal, headless: false, start: undefined, approvalSurface: undefined, manualRerun: true },
          });
          if ("is_error" in result && result.is_error) throw new Error("The manual rerun was denied or failed");
          return result;
        } } : {}),
      });
    };
    const auditCurrentPermissionAsk = (
      ...args: AuditPermissionAskArgs
    ): Promise<void> => {
      args[8] = currentAuditMetadata(args[3]);
      args[9] = sessionId;
      return services.auditWriter.auditPermissionAsk(...args);
    };


    const denialLifecycle: TerminalDenialLifecycle = {
      governed: () => governedTool || pluginAuthLifecycle !== undefined,
      fire: (denial) => services.auditWriter.fireDenied(denial, sessionId, { trustOrigin: permissionContext?.trustOrigin ?? "unknown" },
        { toolName: toolUse.name, denyReason: { source: "tool-executor", reason: denial.reason } }, abortSignal),
    };
    // Registered before the tool lookup, so no attempt ends without a host row and every open attempt is listed.
    let resolvedTool: Tool | undefined;
    services.invocationTerminal.hostTerminal((cause, detail, selected, row) => {
      // A human refusal accepted before the host ended the attempt stays the row's outcome, and a denial; the host's own
      // stop (a quit, a user abort) is a cancellation, and a failed invocation or row is the host's denial.
      const selectedRefusal = isSelectedRefusal(selected) ? selected : undefined;
      const denial = selectedRefusal
        ?? (cause === "host-shutdown" ? hostShutdownDenial()
          : cause === "user-abort" ? isExtensionSwitchedOffAbort(abortSignal?.reason) ? extensionSwitchedOffRefusal() : userAbortRefusal()
          : refusal(detail, HOST_PROVENANCE));
      const kind: TerminalDenyKind = selectedRefusal?.reasonCode === "approval-cancelled" || (selectedRefusal === undefined && cause !== "error") ? "cancelled" : "denied";
      const hostSource = resolvedTool?.source ?? "builtin";
      return services.auditWriter.auditToolCall(sessionId, toolUse.name, hostSource, trustFromSource(hostSource), toolUse.input, detail, true, startTime,
        denial, Infinity, permissionContext, resolvedTool?.category ?? "meta", executionCwd, undefined, selectedRefusal === undefined ? cause : undefined, undefined, currentAuditMetadata(toolUse.input), { row, kind });
    }, denialLifecycle);
    // A browser action is bound by its execute dispatcher, never looked up by name: the registry has no such tool, so a
    // model that names one gets the ordinary unknown-tool result below.
    const boundAction = opts.browserAction;
    if (boundAction !== undefined && (!isBrowserActionTool(boundAction) || boundAction.name !== toolUse.name)) {
      throw new Error(`Browser action binding does not match tool ${toolUse.name}`);
    }
    const candidate = boundAction ?? services.toolRegistry.findByName(toolUse.name);
    const tool = (opts.advertisedToolNames && !opts.advertisedToolNames.has(toolUse.name))
      || candidate?.availableInWorkspace?.(executionCwd) === false ? undefined : candidate;
    resolvedTool = tool;
    if (!tool) {
      const durationMs = Date.now() - startTime;
      await auditCurrentToolCall(sessionId, toolUse.name, "builtin", "high", toolUse.input, t("be_executor.toolNotFoundAudit"), true, startTime, { decision: "deny", reason: t("be_executor.toolNotFoundAudit"), provenance: RULE_PROVENANCE }, Infinity, permissionContext, undefined, executionCwd);
      callbacks?.onToolEnd?.(toolUse.name, t("be_executor.toolNotFound", { name: toolUse.name }), true, meta, undefined, durationMs);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: t("be_executor.toolNotFound", { name: toolUse.name }), is_error: true, hostRefused: true, durationMs });
    }
    governedTool = tool.operationPolicy !== undefined;
    let generationAccess: ReturnType<
      InvocationRunnerServices["pluginGenerationAccessProvider"]
    >;
    let generationLease: PluginGenerationLease<HostPluginGenerationState> | undefined;
    // An aborted call runs leaseless, so a pending generation transition cannot hold it (or the quit join); the
    // owner and model-hidden denies still precede its abort refusal.
    if (tool.pluginGeneration && !abortSignal?.aborted) {
      generationAccess = services.pluginGenerationAccessProvider();
      try {
        if (!generationAccess) {
          throw new Error("plugin generation access is unavailable");
        }
        generationLease = await generationAccess.acquireExact(
          tool.pluginGeneration.pluginId,
          tool.pluginGeneration.generationId,
        );
        // A card the call leaves behind, the one of its rationale included, ends with it.
        if (generationLease.switchedOff) abortSignal = services.invocationTerminal.bindAbortSignal(generationLease.switchedOff);
      } catch (error) {
        const durationMs = Date.now() - startTime;
        const reason = `Plugin generation admission denied: ${
          errorMessage(error)
        }`;
        // Admission the runtime's shutdown closed is the host's stop of the call, a cancellation; any other refusal is a denial.
        const shutdownEnded = endedByPluginRuntimeShutdown(error);
        const denied: PermissionCheckResult = {
          decision: "deny", provenance: shutdownEnded ? HOST_PROVENANCE : RULE_PROVENANCE,
          reason,
          };
        await (shutdownEnded ? auditCancelledToolCall : auditCurrentToolCall)(
          sessionId,
          toolUse.name,
          tool.source,
          trustFromSource(tool.source),
          toolUse.input,
          reason,
          true,
          startTime,
          denied,
          Infinity,
          permissionContext,
          tool.category,
          executionCwd,
        );
        callbacks?.onToolEnd?.(
          toolUse.name,
          reason,
          true,
          meta,
          undefined,
          durationMs,
        );
        return withHostShellExecutionPlan({
          tool_use_id: toolUse.id,
          content: reason,
          is_error: true, ...(!shutdownEnded && { hostRefused: true as const }),
          durationMs,
        });
      }
    }
    const executeAdmitted = async (): Promise<
      ToolResult | RationaleRequiredExecuteOneOutcome
    > => {
    if (
      permissionContext?.expectedMcpServerId &&
      tool.mcpServerId !== permissionContext.expectedMcpServerId
    ) {
      const durationMs = Date.now() - startTime;
      const reason = `MCP tool owner changed: expected '${
        permissionContext.expectedMcpServerId
      }', got '${tool.mcpServerId ?? "unknown"}'`;
      const denied: PermissionCheckResult = {
        decision: "deny", provenance: RULE_PROVENANCE,
        reason,
        };
      await auditCurrentToolCall(
        sessionId,
        toolUse.name,
        tool.source,
        trustFromSource(tool.source),
        toolUse.input,
        reason,
        true,
        startTime,
        denied,
        Infinity,
        permissionContext,
        tool.category,
        executionCwd,
      );
      callbacks?.onToolEnd?.(
        toolUse.name,
        reason,
        true,
        meta,
        undefined,
        durationMs,
      );
      return withHostShellExecutionPlan({
        tool_use_id: toolUse.id,
        content: reason,
        is_error: true, hostRefused: true,
        durationMs,
      });
    }
    source = tool.source;
    trust = trustFromSource(source);
    let invocationCategory = resolveInvocationCategory(tool, toolUse.input, sessionId);
    // Layer 1's read fence, read once per invocation from the wired policy
    // holder rather than per path operand. `=== true` rather than `?? false`
    // because the question is "did a wired PermissionManager ask for reads to
    // be re-fenced": with none wired there is no policy asking for it, which is
    // also the setting's shipped value.
    const jobFolderOnly = isOwnComputerJob(permissionContext?.remoteControllerAuthority);
    const blockReadsOutsideWorkingDirectories = jobFolderOnly ||
      services.permissionManager?.getBlockReadsOutsideWorkingDirectories() === true;
    meta.source = source;
    meta.category = invocationCategory;
    if (tool.pluginId) meta.pluginId = tool.pluginId;
    if (tool.workerId) meta.workerId = tool.workerId;
    if (tool.mcpServerId) meta.mcpServerId = tool.mcpServerId;

    const returnRationaleResumeBlock = async (
      reason: string,
      input: Record<string, unknown>,
      blockedPermission: PermissionCheckResult = {
        decision: "deny", provenance: RULE_PROVENANCE,
        reason,
        },
      hookChain?: HookResult[],
    ): Promise<ToolResult> => {
      const content = "Rationale resume blocked: " + reason;
      const durationMs = Date.now() - startTime;
      callbacks?.onToolEnd?.(toolUse.name, content, true, meta, undefined, durationMs);
      await auditCurrentToolCall(
        sessionId,
        toolUse.name,
        source,
        trust,
        input,
        content,
        true,
        startTime,
        // A block of an answered allow is the policy's own refusal, never the answer's.
        refusal(reason, blockedPermission.decision === "deny" ? blockedPermission.provenance : RULE_PROVENANCE),
        Infinity,
        permissionContext,
        invocationCategory,
        executionCwd,
        undefined,
        undefined,
        hookChain,
      );
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content, is_error: true, hostRefused: true, durationMs });
    };

    // ── The model MUST NOT execute a tool hidden from it ──
    // `findByName` deliberately does NOT filter `modelVisible` (an app-only tool is a
    // registry `Tool` precisely so its CARD's governed call can run under the gate — see
    // `isModelExposedTool` / `ToolRegistry.getModelVisibleTools`). That same resolution
    // means a model `tool_use` naming an app-only tool — e.g. a prompt injection naming
    // `<plugin>_auth_login`, whose handler spawns a credentialed auth BrowserWindow —
    // would otherwise reach the handler. `modelVisible === false` means "hidden from the
    // model" by definition, so the model has no legitimate reason to call it. The
    // governed card/panel arms reach these tools through their OWN origins —
    // `PluginRuntime.callFromApp` ("mcp-app") / `callFromUi` ("ui"), both entering the
    // executor inside a `runWithInvocationOrigin` frame — so the effective invocation
    // origin is the ONE discriminator: the model's main-loop executor runs in NO frame
    // (`currentInvocationOrigin()` → `undefined`) and an LLM/plugin `ctx.callTool` is
    // `"plugin"`; neither is a governed app surface, so both are refused here, at the ONE
    // model-tool_use dispatch site. Fail-closed ALLOW-LIST (only the two governed origins
    // pass — a future origin defaults to denied). Mirrors the `toolNotFound` deny above:
    // the model-facing result is the same "not found" text (no disclosure that the hidden
    // tool exists), audited as a `deny` — never a throw. The card-arm auth-trio deny in
    // `callFromApp` is a SEPARATE, additional defense and is untouched.
    if (!isModelExposedTool(tool)) {
      const invocationOrigin = currentInvocationOrigin();
      if (invocationOrigin !== "mcp-app" && invocationOrigin !== "ui") {
        const durationMs = Date.now() - startTime;
        const modelFacing = t("be_executor.toolNotFound", { name: toolUse.name });
        const deny: PermissionCheckResult = {
          decision: "deny", provenance: RULE_PROVENANCE,
          reason: `model-hidden tool '${toolUse.name}' is not model-callable (origin: ${invocationOrigin ?? "model"})`,
          };
        await auditCurrentToolCall(sessionId, toolUse.name, source, trust, toolUse.input, deny.reason, true, startTime, deny, Infinity, permissionContext, invocationCategory, executionCwd);
        callbacks?.onToolEnd?.(toolUse.name, modelFacing, true, meta, undefined, durationMs);
        return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: modelFacing, is_error: true, hostRefused: true, durationMs });
      }
    }

    // ── User-abort terminal helper — lives in ./pipeline/invocation-context.ts.
    // Its wide capture surface (source/trust/invocationCategory/meta/callbacks/…)
    // is threaded via a named-field deps object; `services.auditWriter` is passed
    // directly.
    const abortDeps = (input: Record<string, unknown>): Parameters<typeof returnUserAbort>[0] => ({
      input,
      toolUse,
      meta,
      callbacks,
      source,
      trust,
      invocationCategory,
      sessionId,
      permissionContext,
      executionCwd,
      startTime,
      auditWriter: services.auditWriter,
      abortSignal,
      audit: currentAuditMetadata(input),
      terminal: services.invocationTerminal,
      onCancelled: () => observeShellRefusal(input, "cancelled"),
    });

    if (abortSignal?.aborted) {
      return withHostShellExecutionPlan(await returnUserAbort(abortDeps(toolUse.input)));
    }

    const foldedExecutionCwd = caseFoldForMatch(canonicalizePathForMatch(executionCwd));
    if (isFilesystemRootPath(foldedExecutionCwd)) {
      const msg = t("be_executor.permBlockCwdRoot", { name: toolUse.name, source });
      const durationMs = Date.now() - startTime;
      const blockedPermission: PermissionCheckResult = {
        decision: "deny", provenance: RULE_PROVENANCE,
        reason: "execution cwd is filesystem root",
        };
      emitToolStart(callbacks, toolUse.name, toolUse.input, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, toolUse.input, msg, true, startTime, blockedPermission, Infinity, permissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    }

    if (!permissionContext?.trustOrigin) {
      const msg = t("be_executor.permBlockTrustOriginMissing", { name: toolUse.name, source });
      const durationMs = Date.now() - startTime;
      const blockedPermission: PermissionCheckResult = {
        decision: "deny", provenance: HOST_PROVENANCE,
        reason: "tool trust origin missing",
        };
      emitToolStart(callbacks, toolUse.name, toolUse.input, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, toolUse.input, msg, true, startTime, blockedPermission, Infinity, permissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    }


    // A P2 paired share is revocable independently of the active Tailnet
    // connection. Recheck before any pre-hook, path prompt, or approval can
    // retain authority after the owner has removed that specific share.
    // Direct ToolExecutor.execute calls bypass runTurn normalization; a transport-origin label never authenticates its caller.
    if (!isRemoteControllerBoundToSession(permissionContext.remoteControllerAuthority, sessionId) || (isRemoteUserOrigin(permissionContext.trustOrigin) && permissionContext.remoteControllerAuthority === undefined)) {
      const reason = "remote-controller-revoked";
      const msg = t("be_executor.permBlockDeny", {
        name: toolUse.name,
        source,
        trust,
        reason,
      });
      const durationMs = Date.now() - startTime;
      const blockedPermission: PermissionCheckResult = {
        decision: "deny", provenance: RULE_PROVENANCE,
        reason,
        };
      emitToolStart(callbacks, toolUse.name, toolUse.input, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, toolUse.input, msg, true, startTime, blockedPermission, Infinity, permissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    }
    // A `cd` in an earlier bash call of this session becomes this call's
    // explicit directory here, before PreToolUse hooks and every permission,
    // approval, route, and preparation binding, so all of them see the
    // directory the command runs in. A hook's rewrite is final.
    const sessionInput = toolUse.name === tool.name && isCanonicalBashTool(tool)
      ? withShellSessionCwd(toolUse.input, {
          sessionId,
          root: executionCwd,
          allowedDirectories: buildRuntimeAllowedDirectories(
            permissionContext?.getAdditionalDirectories?.()
              ?? permissionContext?.additionalDirectories
              ?? [],
            executionCwd,
            jobFolderOnly,
          ),
        })
      : toolUse.input;

    // ── Step 2: PreToolUse Hook ─────────────────────
    // Governed plugin operations keep their effect-capable hooks isolated.
    const preResult: Awaited<ReturnType<HookRunner["runPreHooks"]>> =
      tool.operationPolicy
        ? { action: "allow" }
        : await services.hookRunner.runPreHooks({
            toolName: toolUse.name,
            toolInput: sessionInput,
          });

    if (preResult.action === "deny") {
      if (rationaleResumeContext) {
        return returnRationaleResumeBlock(
          "argument PreToolUse hook denied the sealed action: " +
            (preResult.reason ?? "no reason"),
          toolUse.input,
        );
      }
      const msg = t("be_executor.hookBlockPre", { reason: preResult.reason ?? t("be_executor.hookBlockPreDefaultReason") });
      const durationMs = Date.now() - startTime;
      emitToolStart(callbacks, toolUse.name, toolUse.input, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, toolUse.input, msg, true, startTime, refusal(msg, RULE_PROVENANCE), Infinity, permissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    }

    const rewrittenInput = preResult.action === "modify" && preResult.updatedInput
      ? preResult.updatedInput
      : sessionInput;
    const defaultedInput = withPathFieldDefaults(tool, normalizeMcpResourceReadInput(tool, rewrittenInput));
    const finalInput = isCanonicalPowerShellTool(tool) ? withHostRouteRequirement(defaultedInput) : defaultedInput;
    let resolvedPluginOperation: ResolvedPluginOperation | undefined;
    let pluginOperationPrincipal: PluginOperationPrincipal | undefined;
    if (tool.operationPolicy) {
      const ambientOrigin = currentInvocationOrigin();
      const operationOrigin = ambientOrigin === undefined ? "model" : ambientOrigin;
      try {
        resolvedPluginOperation = resolvePluginOperation(
          tool.operationPolicy,
          finalInput,
          operationOrigin,
        );
        const hostContext =
          permissionContext?.pluginOperation ??
          services.pluginOperationIdentityProvider(tool, sessionId);
        if (hostContext && tool.pluginId) {
          if (
            !tool.pluginGeneration ||
            hostContext.generationId !== tool.pluginGeneration.generationId
          ) {
            throw new Error("host-derived operation generation does not match the resolved tool");
          }
          const appGrantRequired =
            operationOrigin === "ui" || operationOrigin === "mcp-app";
          if (hostContext.appGrantRequired !== appGrantRequired) {
            throw new Error("host-derived operation grant policy does not match the effective origin");
          }
          pluginOperationPrincipal = {
            ownerPluginId: tool.pluginId,
            ownerVersion: hostContext.ownerVersion,
            generationId: hostContext.generationId,
            appSessionId: hostContext.appSessionId,
            accountScopeHash: hostContext.accountScopeHash,
            accountHash: hostContext.accountHash,
          };
        } else {
          throw new Error("host-derived operation identity is missing");
        }
      } catch (error) {
        const reason = errorMessage(error);
        const msg = `Plugin operation denied: ${reason}`;
        const durationMs = Date.now() - startTime;
        const denied: PermissionCheckResult = {
          decision: "deny", provenance: RULE_PROVENANCE,
          reason,
          };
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
          denied,
          Infinity,
          permissionContext,
          invocationCategory,
          executionCwd,
        );
        return withHostShellExecutionPlan({
          tool_use_id: toolUse.id,
          content: msg,
          is_error: true, hostRefused: true,
          durationMs,
        });
      }
    }
    if (pluginAuthLifecycle) {
      const { binding } = pluginAuthLifecycle;
      if (
        !tool.operationPolicy ||
        !tool.pluginId ||
        !tool.pluginGeneration ||
        toolUse.name !== binding.toolName ||
        tool.pluginId !== binding.pluginId ||
        tool.pluginGeneration.generationId !== binding.generationId ||
        !pluginOperationPrincipal ||
        pluginOperationPrincipal.appSessionId !== binding.appSessionId ||
        pluginOperationPrincipal.accountScopeHash !== binding.accountScopeHash
      ) {
        throw new Error(
          "host plugin auth lifecycle does not match the admitted governed Tool",
        );
      }
    }
    if (rationaleResumeContext) {
      let inputsMatch = false;
      try {
        inputsMatch =
          canonicalStringify(toolUse.input) === canonicalStringify(
            rationaleResumeContext.request.control.sealedAction.originalInput,
          ) &&
          canonicalStringify(finalInput) === canonicalStringify(
            rationaleResumeContext.request.control.sealedAction.finalInput,
          );
      } catch {
        inputsMatch = false;
      }
      if (!inputsMatch) {
        return returnRationaleResumeBlock(
          "sealed original/final input changed after argument PreToolUse hooks",
          finalInput,
        );
      }
    }
    if (finalInput !== toolUse.input) {
      invocationCategory = resolveInvocationCategory(tool, finalInput, sessionId);
      meta.category = invocationCategory;
    }

    if (abortSignal?.aborted) {
      return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
    }
  const scriptPre = resolvedPluginOperation
    ? {
        decision: "allow" as const,
        reason: "governed operation hooks are disabled",
        results: [],
      }
    : await runScriptHook(
        services.scriptHookManager,
        "pre",
        toolUse.name,
        source,
        invocationCategory,
        finalInput,
        sessionId,
        permissionContext,
        tool.mcpServerId,
        tool.pluginId,
        undefined,
        undefined,
        tool.pluginGeneration !== undefined,
        abortSignal,
      );
  if (abortSignal?.aborted) return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
  if (scriptPre.decision === "deny") {
    const denied = scriptHookRefusal(scriptPre);
    if (rationaleResumeContext) {
      return returnRationaleResumeBlock(
        "script PreToolUse hook denied the sealed action: " + scriptPre.reason,
        finalInput,
        denied,
        hookChainFromDispatch("pre", scriptPre),
      );
    }
    const msg = t("be_executor.hookBlockScript", { reason: scriptPre.reason });
    const durationMs = Date.now() - startTime;
    emitToolStart(callbacks, toolUse.name, finalInput, meta);
    callbacks?.onToolEnd?.(toolUse.name, msg, true, scriptPre.unjudged ? { ...meta, refusalNotice: scriptPre.reason } : meta, undefined, durationMs);
    await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, denied, Infinity, permissionContext, invocationCategory, executionCwd, undefined, undefined, hookChainFromDispatch("pre", scriptPre));
    return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
  }


    // ── Initial per-invocation state (see ./pipeline/invocation-context.ts).
    // The factory builds the Layer-1 allowed scope + runtime allowed dirs + the
    // parent/own effect ledgers, including the within-round freshness read of
    // additionalDirectories.
    // `invocationAllowedScope` / `invocationRuntimeAllowedDirectories` stay `let`
    // LOCALS here (not context fields): applyApprovedDirectory reassigns them and
    // the sandbox-relaxation blocks below read them inline — boxing them would
    // force edits inside those byte-identical trust-boundary blocks.
    const initialState = createInvocationContext(permissionContext, executionCwd, services.invocationTerminal.correlationId);
    const baseAdditionalDirectories = initialState.baseAdditionalDirectories;
    let invocationAllowedScope = initialState.allowedScope;
    let invocationRuntimeAllowedDirectories = initialState.runtimeAllowedDirectories;
    // Host inference determines risk; governed operations retain the registered
    // category only as a raise-only floor alongside their operation floor.
    // Parent (ambient) + per-invocation effect ledgers — created in the factory
    // (parent captured BEFORE own; full rationale lives in invocation-context.ts).
    const parentEffectLedger = initialState.parentEffectLedger;
    const effectLedger: EffectLedger = initialState.effectLedger;
    invocationCategory = resolveEnforcedCategory(
      services,
      tool,
      invocationCategory,
      finalInput,
      resolvedPluginOperation?.rule.minimumRisk,
    );
    meta.category = invocationCategory;
    // Freeze the shell substrate before any reviewer, memory, or approval path.
    // Only these host-owned builtin tools may consume the plan.
    //
    // Canonical-INSTANCE identity — the narrow, unspoofable derivation. It is
    // deliberately NOT the same question as `BashAstValidator._isBashTool`
    // (Step 2.5 below), which is a wide name regex so that plugin/MCP tools
    // named `shell*`/`exec*`/… still receive POSIX structural analysis; and not
    // the same as `SANDBOX_WRAPPED_SHELL_TOOLS`. Do not unify the three: using
    // instance identity for the structural gate would silently drop every
    // non-builtin shell tool out of it. See
    // `src/tools/__tests__/executor-shell-tool-identity.test.ts`.
    const hostShellToolName =
      invocationCategory !== "shell" || toolUse.name !== tool.name
        ? undefined
        : isCanonicalBashTool(tool)
          ? "bash"
          : isCanonicalPowerShellTool(tool)
            ? "powershell"
            : undefined;
    const hostShellInput = hostShellToolName === undefined
      ? undefined
      : parseHostShellExecutionInput(finalInput);
    if (hostShellInput !== undefined && sessionId !== undefined &&
      (process.platform === "darwin" || process.platform === "linux")) {
      conversationRouteSelection = services.permissionManager?.selectConversationShellRoute(sessionId, permissionContext?.remoteControllerAuthority);
    }
    // Tree U3: a shell waits for a pending container start check instead of taking a host route, and its row says so meanwhile.
    // Past the bound its plan stays blocked and the permission check refuses it with the retry notice.
    const holdForPendingShellRoute = async (): Promise<void> => {
      if (!isWindowsShellRoutePending()) return;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolOutput?.(toolUse.name, t("shellExecution.sandboxStarting"), meta, { note: true });
      try { await waitForShellRouteSettled(abortSignal); }
      finally { callbacks?.onToolOutput?.(toolUse.name, "", meta, { note: true }); }
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
    };
    if (hostShellInput !== undefined) await holdForPendingShellRoute();
    const hostShellExecutionPlan =
      hostShellInput !== undefined
        ? getHostShellExecutionPlan(hostShellInput.executionMode, hostShellToolName === "bash" ? "bash" : "shell", {
            conversationRoute: conversationRouteSelection,
          })
        : undefined;
    const shellPlanProjection = hostShellExecutionPlan === undefined
      ? undefined
      : getHostShellExecutionPlanAuditProjection(hostShellExecutionPlan);
    hostShellExecutionPlanAudit = shellPlanProjection;
    if (shellPlanProjection !== undefined) {
      meta.executionPlan = shellPlanProjection;
    }
    const canonicalFileTool =
      toolUse.name === tool.name && isCanonicalFileTool(tool)
        ? tool
        : undefined;
    const canonicalBrokerLifecycleTool =
      toolUse.name === tool.name && isCanonicalBrokerLifecycleTool(tool)
        ? tool
        : undefined;
    const acquireConfiguredBrokerCapability = async () => {
      const runtime = await import("../workload/runtime.js");
      return runtime.isWorkloadBrokerActive()
        ? await runtime.acquireBrokeredWorkloadCapability(abortSignal)
        : null;
    };
    const updateExecutionRoute = async (
      unresolvedRequirementKind?: "dynamic-path" | "recursive-traversal",
    ): Promise<void> => {
      if (
        hostShellExecutionPlan === undefined || shellPlanProjection === undefined ||
        hostShellInput === undefined ||
        hostShellToolName === undefined
      ) {
        return;
      }
      // Keep the route and operator evidence modules out of the startup graph.
      // Shell calls load them on first use; both remain cached after that.
      const router = await import("../permissions/execution-router.js");
      const brokeredWorkloadCapability = await acquireConfiguredBrokerCapability();
      const operatorAcquisition = brokeredWorkloadCapability === null && hostShellExecutionPlan.fallbackReason !== "disabled-for-conversation"
        ? await (await import("../permissions/operator-container-attestation.js"))
            .acquirePublishedOperatorContainerCapabilityForGrant()
        : null;
      const disposableCapability = operatorAcquisition?.capability ?? null;
      const route = router.buildHostShellExecutionRoute({
        legacyPlan: hostShellExecutionPlan,
        toolName: hostShellToolName,
        command: hostShellInput.command,
        cwd: brokeredWorkloadCapability === null
          ? resolveHostShellWorkingDirectory(executionCwd, hostShellInput.cwd)
          : (await import("../workload/runtime.js")).resolveBrokeredWorkloadPath(
              brokeredWorkloadCapability, hostShellInput.cwd ?? ".",
            ),
        unresolvedRequirementKind,
        timeoutSeconds: hostShellInput.timeoutSeconds,
        background: hostShellInput.runInBackground,
        ...(disposableCapability === null ? {} : { disposableCapability }),
        ...(operatorAcquisition === null
          ? {}
          : { disposableRevalidationLease: operatorAcquisition.revalidationLease }),
        ...(brokeredWorkloadCapability === null
          ? {}
          : { brokeredWorkloadCapability }),
      });
      const authority = route.plan.route === "disposable-container" ? route.plan.disposableCapability?.kind : undefined;
      if (route.plan.route === "disposable-container" && authority === undefined) throw new Error("Disposable shell route has no authority.");
      if (commandRoute === undefined) {
        commandRoute = authority === undefined ? shellPlanProjection.route : Object.freeze({ kind: "disposable", authority });
      } else if ((commandRoute.kind === "disposable" ? commandRoute.authority : undefined) !== authority) {
        if (executionRoutePathPolicyRelaxations !== undefined) router.assertDecidedPathPolicyRelaxations(route.plan, executionRoutePathPolicyRelaxations);
        throw new Error("Shell execution selection changed after issuance.");
      }
      executionRouteRequirementKind = unresolvedRequirementKind;
      executionRoutePlan = route.plan;
      executionRoutePathPolicyRelaxations = router.executionPlanPathPolicyRelaxations(route.plan);
      executionRouteAudit = route.audit;
    };
    const returnExecutionRouteFailure = async (error: unknown): Promise<ToolResult> => {
      const reason = `Execution route unavailable: ${errorMessage(error)}`;
      const durationMs = Date.now() - startTime;
      // A plain error, not a host refusal.
      denialIsNotRefusal = true;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, reason, true, meta, undefined, durationMs);
      await auditCurrentToolCall(
        sessionId,
        toolUse.name,
        source,
        trust,
        finalInput,
        reason,
        true,
        startTime,
        { decision: "deny", reason, provenance: HOST_PROVENANCE },
        Infinity,
        permissionContext,
        invocationCategory,
        executionCwd,
      );
      return withHostShellExecutionPlan({
        tool_use_id: toolUse.id,
        content: reason,
        is_error: true,
        durationMs,
      });
    };
    try {
      await updateExecutionRoute();
      if (canonicalFileTool !== undefined) {
        const capability = await acquireConfiguredBrokerCapability();
        if (capability !== null) {
          normalizedCanonicalFileInput = normalizeCanonicalFileToolInput(
            canonicalFileTool,
            finalInput,
          );
          brokeredFileCapability = capability;
          brokeredFileRouteSelected = true;
        }
      }
      if (canonicalBrokerLifecycleTool !== undefined) {
        const capability = await acquireConfiguredBrokerCapability();
        if (capability !== null) {
          brokeredFileCapability = capability;
          brokeredFileRouteSelected = true;
          normalizedCanonicalFileInput = finalInput;
        }
      }
    } catch (error) {
      return await returnExecutionRouteFailure(error);
    }
    const brokeredHostShellRouteSelected = (): boolean =>
      hostShellToolName !== undefined && isBrokerGuestRoutePlan(executionRoutePlan);
    const disposableShellRouteSelected = (): boolean =>
      hostShellToolName !== undefined && executionRoutePlan?.route === "disposable-container";
    const hostShellRequiresExplicitApproval =
      hostShellExecutionPlan !== undefined &&
      requiresExplicitHostShellApproval(hostShellExecutionPlan, hostShellToolName) &&
      executionRoutePlan?.route !== "disposable-container";
    // The cache key is an authority boundary too: derive it only after the
    // canonical host shell substrate is sealed, then reuse its exact public
    // projection through reviewer, modal, rationale, result, and audit paths.
    //
    // Absorption boundary. `approvalIdentityFor` runs the tool's OWN key
    // derivation, and several tools parse their input schema to build it
    // (BashTool hashes the zod-parsed `command`/`cwd`). That parse sits on the
    // AUTHORIZATION path, before the per-call execution boundary that turns a
    // tool's own throw into an `is_error` tool_result — so a single malformed
    // tool call used to escape as an exception through `executeOne`, past the
    // conversation loop, and reject the whole `ave:chat:send`: one bad
    // argument killed the user's turn. Degrading it here keeps the failure
    // proportionate to its cause (this one call) and, because the model gets a
    // normal error result naming the violation, self-correctable on the next
    // round. Deliberately tool-agnostic: any tool whose key derivation rejects
    // its input takes this path, not just bash.
    let approvalCacheKey: string | undefined;
    let approvalMemory: ApprovalMemory = ARGS_APPROVAL_MEMORY;
    try {
      // The brokered route keys on the guest-normalized input plus the
      // workload, never host paths, so the host-resolved memory scopes do not
      // apply: its remembered decisions stay on exact-args identity.
      ({ approvalCacheKey, approvalMemory } = brokeredFileRouteSelected && brokeredFileCapability !== undefined
        ? {
            approvalCacheKey: `${tool.name}:workload:${sha256Hex(canonicalStringify({
              input: normalizedCanonicalFileInput,
              workload: brokeredFileCapability.workload,
            }))}`,
            approvalMemory: ARGS_APPROVAL_MEMORY,
          }
        : await approvalIdentityFor(
            tool,
            finalInput,
            executionCwd,
            hostShellExecutionPlanAudit,
            sessionId,
          ));
      // Let the tool's schema identify malformed fields before checking the
      // internal plan contract. An input error must remain self-correctable.
      if (hostShellToolName !== undefined && hostShellInput === undefined) {
        throw new Error("Shell input passed tool validation but could not be normalized for an execution plan");
      }
    } catch (err) {
      const detail = errorMessage(err);
      const unavailable = err instanceof ToolUnavailableError;
      const msg = t(unavailable ? "be_executor.toolUnavailable" : "be_executor.invalidToolInput", {
        name: toolUse.name,
        error: detail,
      });
      const durationMs = Date.now() - startTime;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      // Never reached a permission decision, and the same call would fail the same way: nothing to rerun from Recently denied.
      denialRecorded = true;
      // An unavailable tool is a plain error, not a host refusal.
      denialIsNotRefusal = unavailable;
      await auditCurrentToolCall(
        sessionId,
        toolUse.name,
        source,
        trust,
        finalInput,
        msg,
        true,
        startTime,
        {
          decision: "deny", provenance: unavailable ? HOST_PROVENANCE : RULE_PROVENANCE,
          reason: t(unavailable ? "be_executor.toolUnavailableAudit" : "be_executor.invalidToolInputAudit"),
          },
        Infinity,
        permissionContext,
        invocationCategory,
        executionCwd,
      );
      return withHostShellExecutionPlan({
        tool_use_id: toolUse.id,
        content: msg,
        is_error: true, ...(!unavailable && { hostRefused: true as const }),
        durationMs,
      });
    }
    // A command typed into the user's own host terminal runs on the host and nowhere else. Seal that route with the same router the shells
    // use, with its empty path-policy relaxations. The write fence checks whether the command still belongs on that route.
    let hostTerminalRoute: ExecutionStageContext["hostTerminalRoute"];
    const hostTerminalCommand = isCanonicalTerminalRunTool(tool) && approvalMemory.kind === "key"
      && approvalMemory.scope.kind === "terminal-command" && typeof finalInput.command === "string"
      ? { command: finalInput.command, cwd: approvalMemory.scope.physicalCwd, shell: approvalMemory.scope.shell } : undefined;
    // The agent's command is a host shell under the boot privacy floor: the permission check gets the host plan only when it carries that floor.
    if (hostTerminalCommand !== undefined) await holdForPendingShellRoute();
    const hostTerminalPlan = hostTerminalCommand === undefined ? undefined : getHostShellExecutionPlan("host");
    const hostTerminalFloorPlan = hostTerminalPlan !== undefined
      && (blockedShellPlanDenial(hostTerminalPlan) !== undefined || requiresUnsandboxedShellAsk(hostTerminalPlan)) ? hostTerminalPlan : undefined;
    if (hostTerminalReapproval && (
      hostTerminalCommand === undefined || approvalMemory.kind !== "key" ||
      canonicalStringify(approvalMemory.scope) !== canonicalStringify(hostTerminalReapproval.scope) ||
      canonicalStringify(finalInput) !== canonicalStringify(hostTerminalReapproval.input) ||
      hostTerminalPlan?.identity !== hostTerminalReapproval.backend ||
      services.permissionManager?.getPolicyEpoch() !== hostTerminalReapproval.policyEpoch
    )) {
      return await returnExecutionRouteFailure(new Error("The terminal target, execution plan or policy changed before reapproval."));
    }
    // A blocked plan has no host route to seal; its denial is decided below, and the tool types nothing without a sealed route.
    if (hostTerminalCommand !== undefined && hostTerminalPlan !== undefined && blockedShellPlanDenial(hostTerminalFloorPlan) === undefined) {
      const buildHostTerminalRoute = async (legacyPlan?: HostShellExecutionPlan) => {
        const router = await import("../permissions/execution-router.js");
        const broker = await acquireConfiguredBrokerCapability();
        const operator = broker === null
          ? await (await import("../permissions/operator-container-attestation.js")).acquirePublishedOperatorContainerCapabilityForGrant()
          : null;
        const route = router.buildHostShellExecutionRoute({
          legacyPlan: legacyPlan ?? getHostShellExecutionPlan("host"),
          toolName: hostTerminalCommand.shell === "pwsh" ? "powershell" : "bash",
          command: hostTerminalCommand.command,
          cwd: hostTerminalCommand.cwd,
          // The command runs in the user's own shell with no host deadline; the route records how long the tool waits on it.
          timeoutSeconds: TOOL_TIMEOUT_POLICY.terminalRunWaitMaxMs / 1000,
          background: false,
          ...(operator === null ? {} : { disposableCapability: operator.capability, disposableRevalidationLease: operator.revalidationLease }),
          ...(broker === null ? {} : { brokeredWorkloadCapability: broker }),
        });
        return { router, plan: route.plan };
      };
      try {
        const [{ isWorkloadBrokerActive }, { isOperatorContainerPublished }] = await Promise.all([
          import("../workload/runtime.js"),
          import("../permissions/operator-container-attestation.js"),
        ]);
        const sealed = await buildHostTerminalRoute(hostTerminalPlan);
        if (sealed.plan.route !== "host") {
          throw new Error("a command for the user's own terminal runs only on the host, and this host now routes shell effects elsewhere");
        }
        executionRoutePathPolicyRelaxations = sealed.router.executionPlanPathPolicyRelaxations(sealed.plan);
        const decided = executionRoutePathPolicyRelaxations;
        const decidedLegacyPlanIdentity = sealed.plan.legacyPlanIdentity;
        const route = Object.freeze({
          decidedBackend: hostTerminalPlan.identity,
          floorPlan: hostTerminalFloorPlan,
          backendIdentity: () => {
            try {
              if (isWorkloadBrokerActive() || isOperatorContainerPublished()) return undefined;
              return getHostShellExecutionPlan("host").identity;
            } catch {
              return undefined;
            }
          },
          recheck: async () => {
            const current = await buildHostTerminalRoute();
            current.router.assertDecidedPathPolicyRelaxations(current.plan, decided);
            if (current.plan.route !== "host" || current.plan.legacyPlanIdentity !== decidedLegacyPlanIdentity) {
              throw new Error(current.router.PATH_POLICY_DECISION_MISMATCH_ERROR);
            }
          },
        });
        hostTerminalRoute = route;
        if (hostTerminalReapproval) {
          finalizeExecutionRouteGrant = async () => {
            await route.recheck();
            return undefined;
          };
        }
      } catch (error) {
        return await returnExecutionRouteFailure(error);
      }
    }
    // Exact Settings decisions are evaluated at the first point where every
    // identity component is host-finalized. This is deliberately before shell
    // and allowed-directory prompts: a persistent exact deny must block the
    // matching invocation without asking the user to grant a prerequisite
    // directory scope first.
    //
    // A corrupt exact-decision store (Store B) is not a reason to block every
    // tool call: the store's denies are unknown, so non-read calls must ask
    // (PermissionManager fails them closed with the file named as the
    // reason), while reads keep the normal permission matrix. Any other
    // lookup failure still blocks this invocation.
    let permissionStoreError: string | undefined;
    if (!rationaleResumeContext) {
      let exactDecisionBlockReason: string | null = null;
      try {
        const storedDecision = await lookupUserDecision(
          toolUse.name,
          canonicalStringify(finalInput),
          source,
          permissionContext.trustOrigin,
          approvalCacheKeyIdentity(approvalCacheKey, approvalMemory),
          executionCwd,
          sessionId,
        );
        if ((storedDecision?.decision ?? "allow") === "deny") {
          exactDecisionBlockReason = "tool decision for this input or target denied in permission settings";
        }
      } catch (err) {
        if (err instanceof UserApprovalStoreCorruptError) {
          log.error("%s", err.message);
          permissionStoreError = err.message;
        } else {
          log.warn(
            "exact permission decision lookup failed; blocking invocation: %s",
            errorMessage(err),
          );
          exactDecisionBlockReason = "exact permission decision store unavailable";
        }
      }

      if (exactDecisionBlockReason) {
        const blockedPermission: PermissionCheckResult = {
          decision: "deny", provenance: HOST_PROVENANCE,
          reason: exactDecisionBlockReason,
          };
        const msg = t("be_executor.permBlockDeny", {
          name: toolUse.name,
          source,
          trust,
          reason: exactDecisionBlockReason,
        });
        const durationMs = Date.now() - startTime;
        emitToolStart(callbacks, toolUse.name, finalInput, meta);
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
          blockedPermission,
          Infinity,
          permissionContext,
          invocationCategory,
          executionCwd,
        );
        return withHostShellExecutionPlan({
          tool_use_id: toolUse.id,
          content: msg,
          is_error: true, hostRefused: true,
          durationMs,
        });
      }
    }
    // The substrate the effects land on, as the executor selected it above:
    // a broker-backed disposable-container shell route, or the brokered
    // canonical file route. Host-derived here and only here, and assigned
    // unconditionally so a value inherited on the caller's context can never
    // grade a host-routed call as a guest. The operator-attested container is
    // deliberately not a substrate (see `DisposableSubstrate`).
    const disposableSubstrate: DisposableSubstrate | undefined =
      isBrokerGuestRoutePlan(executionRoutePlan)
        ? { authority: "workload-broker", id: executionRoutePlan.disposableCapability.id }
        : brokeredFileRouteSelected && brokeredFileCapability !== undefined
          ? { authority: "workload-broker", id: brokeredFileCapability.workload.id }
          : undefined;
    const ownerAwayTurn = ownerAway(permissionContext.start);
    const checkFileAttendance = ownerAwayTurn && canonicalFileTool !== undefined && invocationCategory === "write";
    const checkShellAttendance = () => hostShellToolName !== undefined && !disposableShellRouteSelected() &&
      (hostShellExecutionPlan?.mode === "plain" || ownerAwayTurn);
    const approvalSessionId = permissionContext.unattributedApproval ? undefined : sessionId;
    const hasRemoteApprover = () => !permissionContext.unattributedApproval &&
      (checkFileAttendance || checkShellAttendance() && hostShellExecutionPlan?.executionRequest === "default" &&
        (hostShellExecutionPlan.mode === "plain" || hostShellExecutionPlan.sandboxed)) &&
      services.approvalGate?.hasRemoteToolApprovalRecipient?.(sessionId, permissionContext.remoteControllerAuthority) === true;
    const invocationPermissionContext: ToolPermissionContext = {
      ...permissionContext,
      content: contentOfCall(permissionContext.content, { ...permissionContext, approvalReasonPrefix, stagedOrigin: overlayTriggerOrigin }),
      get approvalSurface() { return hasRemoteApprover() ? "interactive" : permissionContext.approvalSurface; },
      get headless() {
        if (hasRemoteApprover()) return false;
        if (permissionContext.headless === true) return true;
        if (!beganUnseen(permissionContext.start) && !checkFileAttendance && !checkShellAttendance()) return false;
        // A page counts only where the person began the turn: for a schedule, a window has to show the chat right now.
        return services.approvalGate?.hasToolApprovalRecipient?.(approvalSessionId) === false
          && (ownerAwayTurn || beganUnseen(permissionContext.start) || services.approvalGate.hasPageRecipient?.(approvalSessionId) !== true);
      },
      rationaleAvailable: rationaleBatchContext !== undefined || rationaleResumeContext !== undefined,
      ...(approvalCacheKey ? { approvalCacheKey } : {}),
      approvalMemory,
      shellAnalysisLimited: undefined,
      containedPowerShellRead: undefined,
      windowsNativeInvocation: undefined,
      disposableSubstrate,
      get disposableShellRoute() { return disposableShellRouteSelected(); },
      newRepositories: { controls: [] },
      unattendedGit: {},
      guestCwd: isBrokerGuestRoutePlan(executionRoutePlan) ? executionRoutePlan.cwd : undefined,
      ...(permissionStoreError === undefined ? {} : { permissionStoreError }),
    };
    if (isBrokerGuestRoutePlan(executionRoutePlan) && hostShellToolName === "bash" && hostShellInput !== undefined && services.permissionManager?.getMode?.() === "allow") {
      const capability = await acquireConfiguredBrokerCapability();
      if (capability !== null) {
        const { guestRepositoryFacts } = await import("./guest-new-repository.js");
        const guest = await guestRepositoryFacts({
          capability, command: hostShellInput.command, cwd: executionRoutePlan.cwd, executionCwd, toolUseId: toolUse.id, signal: abortSignal,
        });
        invocationPermissionContext.guestHoldsNoRepository = guest.holdsNoRepository;
        invocationPermissionContext.guestPathIsAbsent = guest.isAbsent;
      }
    }
    if ((checkFileAttendance || checkShellAttendance()) &&
        services.approvalGate?.hasUnresponsiveToolApprovalRecipient?.(approvalSessionId) === true) {
      const reasonCode = "approval-recipient-unresponsive";
      const message = t("reasonCodes.approval-recipient-unresponsive");
      const permission: PermissionCheckResult = { ...refusal(message, HOST_PROVENANCE), reasonCode };
      const durationMs = Date.now() - startTime;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, message, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, message, true, startTime,
        permission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({
        tool_use_id: toolUse.id, content: message, is_error: true, hostRefused: true, durationMs,
      });
    }
    const approvalPurpose = buildApprovalPurposeSuggestion(finalInput, invocationPermissionContext);
    const auditInput = auditSafeToolInput(
      finalInput,
      currentAuditMetadata(finalInput),
    );
    // The same physical cwd supplies project policy, every card, and the native launch.
    let hostShellExecutionPermitBinding: HostShellExecutionPermitBinding | undefined;
    // What a person's answer to this call may be spent on, named on every card the call opens: a host shell's permit and policy
    // record, and typing into the user's host terminal.
    const answerUses = (): readonly StandingAnswerUse[] => [
      ...(hostShellExecutionPermitBinding === undefined ? [] : ["shell-permit", "shell-policy"] as const),
      ...(hostTerminalRoute === undefined ? [] : ["terminal-write"] as const),
    ];
    if (hostShellExecutionPlan !== undefined && hostShellToolName !== undefined && !brokeredHostShellRouteSelected()) {
      const binding = {
        plan: hostShellExecutionPlan, toolName: hostShellToolName, toolUseId: toolUse.id,
        rawInput: finalInput, executionCwd, extraAllowedDirectories: [],
      } as const;
      try {
        hostShellExecutionPermitBinding = windowsObligationsApply() && hostShellInput
          ? await withWindowsShellDirectory(resolveHostShellWorkingDirectory(executionCwd, hostShellInput.cwd),
            () => buildHostShellExecutionPermitBinding(binding), abortSignal)
          : buildHostShellExecutionPermitBinding(binding);
      } catch (error) {
        if (abortSignal?.aborted) return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
        return await returnExecutionRouteFailure(error);
      }
      if (hostShellExecutionPermitBinding?.cwdIdentity !== undefined) {
        shellApprovalDirectory = createShellApprovalDirectory(hostShellExecutionPermitBinding);
      }
    }
    const processCwd = shellApprovalDirectory !== undefined ? { directory: shellApprovalDirectory }
      : isBrokerGuestRoutePlan(executionRoutePlan) ? { guestRoute: executionRoutePlan } : undefined;
    let hostShellAnswer: StandingAnswer | undefined;
    let hostShellAllowRuleDecision: PermissionCheckResult | undefined;
    const makeEvaluationContext = (input: {
      pathFields: readonly string[];
      targetFilePaths?: readonly string[];
      sensitivePathsAdjacent?: readonly string[];
    }): PermissionEvaluationContext => buildPermissionEvaluationContext({
      policyMode: services.permissionManager?.getMode?.() ?? "unmanaged",
      headless: invocationPermissionContext.headless === true,
      source,
      category: invocationCategory,
      trustOrigin: invocationPermissionContext.trustOrigin,
      executionCwd,
      allowedDirectories: invocationAllowedScope.directories,
      pathFields: input.pathFields,
      targetFilePaths: input.targetFilePaths ?? [],
      sensitivePathsAdjacent: input.sensitivePathsAdjacent ?? [],
    });

    const canonicalTargets: Array<{ filePath: string; canonicalPath: string; runtimePath: string }> = [];
    const isWindows = process.platform === "win32";
    let unsealedRuleSubject = isWindows ? scopedRuleSubjectFor(tool, finalInput, executionCwd) : undefined;
    const resolveFileTarget = (filePath: string, localRequired = false) => {
      const isEdit = unsealedRuleSubject?.kind === "edit";
      const resolvedTarget = (runtimePath: string) => ({
        filePath, canonicalPath: caseFoldForMatch(foldCanonicalPathSeparators(runtimePath)), runtimePath,
      });
      const seen = new Map<string, ReturnType<typeof observeWindowsTarget>>();
      const observe = (path: string) => {
        let target = seen.get(path);
        if (target === undefined) {
          target = observeWindowsTarget(path, isEdit);
          seen.set(path, target);
        }
        return target.path;
      };
      let runtimePath: string;
      try {
        runtimePath = isEdit ? resolveShellFilesystemPath(filePath, executionCwd, undefined, observe) : observe(filePath);
      } catch (error) {
        rethrowLocalityFailure(error);
        // A share, device or mapped path still needs a policy decision. Only a proven local route can issue a seal.
        if (localRequired || isEdit || !(error instanceof Error) || !("code" in error) || error.code !== "ENETWORKSHAREPATH" ||
            ("incomplete" in error && error.incomplete === true)) throw error;
        const reached = localDriveAlias(filePath) !== undefined ? resolvePathForPolicy(filePath)
          : "reached" in error && typeof error.reached === "string" ? error.reached : filePath;
        return { target: resolvedTarget(reached), observation: undefined };
      }
      // The lexical and physical readings of parent traversal must also agree on the object.
      const evidence = [...seen.values()].filter(target => target.path === runtimePath);
      const observation = evidence[0];
      if (observation === undefined) throw new TargetIdentityChangedError();
      for (const other of evidence.slice(1)) assertWindowsTarget(observation, other);
      return { target: resolvedTarget(runtimePath), observation };
    };
    // Sealed by the initial path judgment: each operand's runtime path and the project anchors of its write judgment.
    let fileTargetSeal: TargetSeal | undefined;
    const assertFileTargetsUnchanged = (): void => { fileTargetSeal?.verify(); };
    // A grant commit stands only on the targets and the directory its card approved, checked with the commit itself.
    const grantStillSealed = (directorySeal: TargetSeal | undefined): boolean => sealsHold(fileTargetSeal, directorySeal);
    const denyFileTargets = async (reason: string): Promise<ToolResult> => {
      const durationMs = Date.now() - startTime;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, reason, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, reason, true, startTime, refusal(reason, RULE_PROVENANCE), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: reason, is_error: true, hostRefused: true, durationMs });
    };
    const denyUnresolvedFileTargets = async (reason: string): Promise<ToolResult> => {
      const result = await denyFileTargets(reason);
      if (sessionId !== undefined && (invocationCategory === "read" || invocationCategory === "write") && unattendedStageOf(sessionId)?.isolation.proven) {
        reportUnattendedDenial({
          sessionId, code: "outside-envelope",
          call: { toolName: toolUse.name, source, inputSummary: JSON.stringify(auditInput) },
        });
      }
      return result;
    };
    const changedTargetReason = t("be_executor.fileTargetChanged");
    let directoryAuthorization: AuthorizationStageContext["directoryAuthorization"];
    // With nobody there: a copy or an unpacked archive whose destination is in the project reads its source where read_file may.
    let readsIntoProject = false;
    const directoryApprovalSignal = (approvalSignal?: AbortSignal) =>
      approvalSignal && abortSignal ? AbortSignal.any([approvalSignal, abortSignal]) : approvalSignal ?? abortSignal;
    const directoryGrantGuard = (signal?: AbortSignal) =>
      invocationApprovalPersistenceGuard(invocationPermissionContext.remoteControllerAuthority, sessionId, signal);
    const cancelDirectoryGrant = async (
      signal = services.invocationTerminal.bindAbortSignal(),
      approvalCancellation?: NonNullable<ReturnType<typeof getApprovalFailureOutcome>>,
    ): Promise<ToolResult> => {
      const cancellationSignal = signal.aborted ? signal : services.approvalGate?.shutdownSignal ?? signal;
      return withHostShellExecutionPlan(await returnUserAbort({
        ...abortDeps(finalInput), abortSignal: cancellationSignal, permissionContext: invocationPermissionContext, approvalCancellation,
      }));
    };
    const denyDirectoryGrant = async (signal?: AbortSignal, reason = "remote-controller-revoked"): Promise<ToolResult> => {
      if (signal?.aborted) return cancelDirectoryGrant(signal);
      const msg = t("be_executor.permBlockDeny", { name: toolUse.name, source, trust, reason });
      const durationMs = Date.now() - startTime;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime,
        refusal(reason, RULE_PROVENANCE), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    };
    const requestOutOfAllowedDirectoryAccess = async (
      // `realPath`: the resolved location in its on-disk spelling; `canonicalPath` is the case-folded matching form.
      // `outsidePaths`: display data for the card, every path of the call that lies outside; a shell command's ask carries none.
      outOfAllowedTarget: { filePath: string; canonicalPath: string; realPath: string; outsideWrite?: true | undefined; outsidePaths?: readonly string[] },
      dirLayerResult: PermissionCheckResult,
      requestSensitivePathPattern: string | null,
      reviewerPathFields: readonly string[],
      behavior?: { reviewedPermission: PermissionCheckResult; requestId: string; allowedDirectories: readonly string[]; abortSignal?: AbortSignal },
      invocationScopePaths?: readonly string[],
    ): Promise<
      | { allowed: true; approvedDirectory: string; scope: "turn" | "session" | "always"; directorySeal?: TargetSeal; permissionResult?: PermissionCheckResult; humanApproved?: StandingAnswer; pendingRationale?: true; requestHumanApproval?: NonNullable<AuthorizationStageContext["directoryAuthorization"]>["requestHumanApproval"]; approvalDecision?: ApprovalDecision }
      | { allowed: false; result: ToolResult; approvalDecision?: ApprovalDecision }
    > => {
      const abortSignal = services.invocationTerminal.bindAbortSignal(behavior?.abortSignal);
      const directoryScope = [...(behavior?.allowedDirectories ?? invocationAllowedScope.directories)];
      const makeDirectoryEvaluationContext = (input: Parameters<typeof makeEvaluationContext>[0]): PermissionEvaluationContext =>
        ({ ...makeEvaluationContext(input), allowedDirectories: [...directoryScope] });
      const headless = invocationPermissionContext.headless === true;
      const manager = services.permissionManager;
      if (!manager) throw new Error("Directory authorization requires the permission manager");
      const command = typeof finalInput.command === "string" ? finalInput.command : undefined;
      const terminalScope = isCanonicalTerminalRunTool(tool) ? terminalCommandScopeOf(approvalMemory) : undefined;
      const shellSubject = command !== undefined && (isCanonicalBashTool(tool) || isCanonicalPowerShellTool(tool) || terminalScope !== undefined)
        ? { kind: "shell" as const, dialect: isCanonicalPowerShellTool(tool) ? "powershell" as const : "bash" as const, command,
            cwd: terminalScope?.cwd ?? resolveHostShellWorkingDirectory(executionCwd, typeof finalInput.cwd === "string" ? finalInput.cwd : undefined) }
        : undefined;
      const projectRulesCwd = hostShellExecutionPermitBinding?.cwdIdentity?.realpath ?? shellSubject?.cwd ?? executionCwd;
      if (!disposableShellRouteSelected() && hostShellExecutionPlan?.mode === "plain") await manager.ensurePermissionRulesLoaded(projectRulesCwd);
      else await manager.ensureProjectRulesLoaded(projectRulesCwd);
      const directoryContext = (): PermissionCheckContext => ({
          ...invocationPermissionContext, sessionId, projectRulesCwd,
          unattendedInvokedEffect: tool.unattendedEffect ?? "unknown",
          unattendedCallInput: auditInput,
          invocationSubject: finalInput, invocationCwd: executionCwd,
          ...(hostShellExecutionPermitBinding ? { hostShellCwdIdentity: hostShellExecutionPermitBinding.cwdIdentity ?? null } : {}),
          userOwnedBrowser: userOwnedBrowserScopeOf(tool, approvalMemory),
          agentBrowser: agentBrowserScopeOf(tool, approvalMemory),
          ...(terminalScope !== undefined ? { hostTerminalTurn: terminalScope, trustOrigin: invocationPermissionContext.trustOrigin } : {}),
          outsideDirectory: true,
          ...(invocationCategory === "read" && blockReadsOutsideWorkingDirectories ? { admissionDenial: { code: "read-boundary", reason: "This read is outside the configured allowed directories." } } : {}),
          ...(invocationCategory === "shell" ? { ...(shellSubject ? { ruleSubject: shellSubject } : {}), hostShellExecutionPlan: hostShellExecutionPlan ?? hostTerminalFloorPlan,
            shellEscalated: true,
            ...(hostShellExecutionPlan !== undefined && disposableSubstrate === undefined ? { nativeToolLaunch: true as const } : {}),
            shellExecution: { runsSandboxed: hostShellExecutionPlan !== undefined && isConfinedHostShellExecution(hostShellExecutionPlan, disposableSubstrate),
              ...(isCanonicalBashTool(tool) && preparedShellInvocation !== undefined && !isWindowsContainerShell(hostShellExecutionPlan)
                && invocationPermissionContext.disposableSubstrate === undefined && !brokeredHostShellRouteSelected()
                ? { environmentSnapshot: preparedShellFacts(preparedShellInvocation).environment,
                    allowedDirectories: invocationRuntimeAllowedDirectories } : {}),
            } } : {
            ruleSubject: scopedRuleSubjectFor(tool, finalInput, executionCwd, canonicalTargets),
            fileWritePolicy: { insideProject: false, destinationInsideProject: readsIntoProject, checkpointAvailable: false, directoryApproved: false },
          }),
          ...(approvalReasonPrefix || invocationPermissionContext.otherPrincipal ? { floor: otherPrincipalFloor("This action requires the user's approval.", approvalReasonPrefix ? undefined : floorFromFileReads(invocationPermissionContext.content)) } : {}),
      });
      let originalDirectoryPermission: PermissionCheckResult | undefined;
      const checkDirectoryPermission = (): PermissionCheckResult => withLocalityDecision(() => {
        assertFileTargetsUnchanged();
        return manager.checkDetailed(toolUse.name, source, invocationCategory, overlayTriggerOrigin, directoryContext(), { recheck: originalDirectoryPermission });
      });
      let directoryPermission: PermissionCheckResult;
      try {
        const initial = withLocalityDecision(() => {
          assertFileTargetsUnchanged();
          return behavior === undefined
            ? manager.checkDetailed(toolUse.name, source, invocationCategory, overlayTriggerOrigin, directoryContext(), { signal: abortSignal })
            : manager.recheckPermission(behavior.reviewedPermission);
        });
        directoryPermission = "pending" in initial ? await initial.pending : initial;
        originalDirectoryPermission = directoryPermission;
        if ("pending" in initial) withLocalityDecision(assertFileTargetsUnchanged);
      } catch (error) {
        if (!isWindows || canonicalTargets.length === 0) throw error;
        return { allowed: false, result: await denyFileTargets(changedTargetReason) };
      }
      const memoryRequest = directoryPermission.pipelineRequest;
      if (behavior === undefined && directoryPermission.decision !== "allow" && memoryRequest && !memoryRequest.unattended && !memoryRequest.admissionDenial && !memoryRequest.floor
        && !memoryRequest.rules?.deny && !memoryRequest.rules?.ask && !memoryRequest.manualRerun && !rationaleResumeContext
        && !memoryRequest.fileWrite?.headlessEdit && !memoryRequest.shell?.headlessExecution) {
        const remembered = await services.tryUserApprovalMemorySkip(toolUse.name, source, invocationCategory, reviewerPathFields,
          finalInput, executionCwd, directoryScope, [], invocationPermissionContext, approvalCacheKey, {},
          JSON.stringify([meta.groupId, meta.toolUseId]), tool.mcpServerId, tool.workerId, tool.pluginId, hostShellExecutionPlan, auditInput, sessionId);
        if (remembered) directoryPermission = manager.resolveRememberedPermission(directoryPermission, remembered.reason);
      }
      if (behavior === undefined && directoryPermission.reviewer?.verdict === undefined && directoryPermission.reviewer) {
        const reviewerArgs = [manager, toolUse.name, source, invocationCategory, reviewerPathFields, finalInput,
          directoryScope, [] as string[], invocationPermissionContext,
          makeDirectoryEvaluationContext({ pathFields: reviewerPathFields, targetFilePaths: [outOfAllowedTarget.filePath] }),
          {}, callbacks, meta, approvalPurpose, hostShellExecutionPlan, abortSignal, auditInput, sessionId, directoryPermission] as const;
        if (headless || (memoryRequest?.unattended && directoryPermission.reviewer.route === "headless")) {
          directoryPermission = (await dispatchReviewerForHeadless(...reviewerArgs)).permissionResult;
        } else {
          directoryPermission = await dispatchReviewerForInteractiveAuto(...reviewerArgs) ?? directoryPermission;
        }
      }
      if (directoryPermission.decision === "allow") return { allowed: true, approvedDirectory: outOfAllowedTarget.realPath, scope: "turn", permissionResult: directoryPermission,
        ...(rationaleResumeContext === undefined ? {} : { pendingRationale: true as const }) };
      if (directoryPermission.decision === "deny") {
        const unanswered = isNoApproverDenial(directoryPermission.reasonCode);
        const msg = unanswered ? unansweredRefusal(directoryPermission.reason, { ...directoryPermission, outsideFolders: true }) : directoryPermission.reason;
        if (unanswered) {
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(toolUse.name, unansweredNotice(toolUse.name, source, { ...directoryPermission, outsideFolders: true }, undefined), true,
            { ...meta, hostDenial: "no-approver", hostDenialReason: "no-approver" }, undefined, Date.now() - startTime);
        } else if (directoryPermission.reasonCode === "policy-unreadable") {
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(toolUse.name, msg, true, { ...meta, refusalNotice: manager.unreadableRulesNotice(projectRulesCwd) ?? msg }, undefined, Date.now() - startTime);
        }
        await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, directoryPermission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
        return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true,
          ...(unanswered ? { refusedBeforeRun: true as const, unansweredRefusals: noteUnansweredInTurn(source, toolUse, executionCwd) } : {}), durationMs: Date.now() - startTime }) };
      }
      dirLayerResult = directoryPermission;
      const directoryRequestId = behavior?.requestId ?? randomUUID();
      const directoryAction = toolUseAction(toolUse.id);
      // The folder card's answer also stands for the call itself, so it names the call's kinds beside its own grant.
      const directoryUses: readonly StandingAnswerUse[] = ["directory-grant", "rule-save", ...answerUses()];
      const directoryCard = openPendingAnswerCard(manager, dirLayerResult, checkDirectoryPermission, "stale-refused",
        { gate: services.approvalGate ?? {}, requestId: directoryRequestId, action: directoryAction, uses: directoryUses });

      const trustOrigin = invocationPermissionContext.trustOrigin;
      // A directory-confirm modal is an approval like any other, so it carries
      // the same host-set origin marker. Leaving it off here would make the
      // marker's absence mean two different things depending on which surface
      // asked, which is exactly what a positive marker exists to avoid.
      const remoteControllerOrigin = remoteControllerOriginOf(
        invocationPermissionContext.remoteControllerAuthority,
      );
      const validation = validateDirectoryAddition(outOfAllowedTarget.realPath);
      if (!validation.ok) {
        // A path the host will never add to the allowed set — the filesystem
        // root, or a Layer-0 sensitive pattern. The VERDICT matches an ordinary
        // out-of-allowed read (both refuse), so the guidance matches too; only
        // the root sentence differs, because root is the one target no
        // authorization can ever cover and the model has to be told to name a
        // subdirectory rather than keep asking for `/`.
        const msg = t("be_executor.dirPolicyBlock", { name: toolUse.name, reason: validation.reason, filePath: outOfAllowedTarget.filePath })
          + buildPolicyDenialGuidance({
            rule: "allowed-directories/not-grantable",
            operand: outOfAllowedTarget.filePath,
            retry: "never",
            alternative: "retarget-under-authorized-directory",
            allowedDirectories: directoryScope,
            readsUnfenced: !blockReadsOutsideWorkingDirectories,
            filesystemRootReference: isFilesystemRootPath(outOfAllowedTarget.canonicalPath),
          });
        const durationMs = Date.now() - startTime;
        emitToolStart(callbacks, toolUse.name, finalInput, meta);
        callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
        await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, refusal(dirLayerResult.reason, RULE_PROVENANCE), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
        return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs }) };
      }
      // Detect whether the request path itself is a directory (e.g.
      // `list_files /Users/example`) so the auto-suggest goes to the path
      // itself rather than its parent. The stat is used here only to
      // hint the UI suggestion — the actual permission check downstream
      // is prefix-based and unaffected by TOCTOU, and the user must
      // re-type the suggested path before persisting (phishing defense).
      const suggestedParent = withLocalityDecision(() => {
        let isDirectoryTarget = false;
        try {
          isDirectoryTarget = localFs.stat(admitLocalRoute(outOfAllowedTarget.realPath).verdict).isDirectory();
        } catch (error) {
          rethrowLocalityFailure(error);
        }
        return pickClosestParent(outOfAllowedTarget.realPath, directoryScope, isDirectoryTarget);
      });

      const rationaleRuntime = rationaleBatchContext?.runtime;
      const rationaleControl = rationaleResumeContext?.request.control;
      const eligibleDirectoryChoice = behavior === undefined && isRationaleEligible({
        permission: directoryPermission,
        anchor: rationaleRuntime?.requestAnchor ?? rationaleControl?.anchor,
        ...(rationaleControl === undefined ? {} : { humanApprovalControl: rationaleControl }),
        invocationTrustOrigin: invocationPermissionContext.trustOrigin,
        rationaleProvenance: rationaleRuntime?.rationaleProvenance ?? rationaleControl?.action.rationaleProvenance ?? { startedFromUserKeyboard: false, taint: "none" },
        headless, forceModal: directoryPermission.forceModal, approvalReasonPrefix,
      });
      if (eligibleDirectoryChoice) {
        // These exact targets are provisional validator inputs only. Execution still requires the sealed receipt.
        return { allowed: true, approvedDirectory: outOfAllowedTarget.realPath, scope: "turn",
          permissionResult: directoryPermission, pendingRationale: true,
          requestHumanApproval: async ({ requestId, abortSignal: approvalAbortSignal }) => {
            const beforeDirectories = [...(invocationPermissionContext.getAdditionalDirectories?.() ?? invocationPermissionContext.additionalDirectories ?? [])];
            const resolution = await requestOutOfAllowedDirectoryAccess(outOfAllowedTarget, dirLayerResult,
              requestSensitivePathPattern, reviewerPathFields,
              { reviewedPermission: directoryPermission, requestId, allowedDirectories: directoryScope, abortSignal: approvalAbortSignal }, invocationScopePaths);
            if (resolution.approvalDecision === undefined && !resolution.allowed && resolution.result.is_error === true) {
              throw new RationaleHumanApprovalDeniedError(resolution.result.content);
            }
            if (resolution.approvalDecision === undefined) throw new Error("Directory approval did not produce an authenticated decision");
            if (resolution.allowed && resolution.scope !== "turn") {
              const prepare = isWindows ? () => prepareApprovedDirectories([resolution.approvedDirectory]) : undefined;
              const denied = await propagateGrantScope(
                resolution.approvedDirectory, resolution.scope, resolution.permissionResult?.provenance ?? RULE_PROVENANCE,
                resolution.directorySeal, directoryApprovalSignal(approvalAbortSignal), prepare,
              );
              if (denied) throw new RationaleHumanApprovalDeniedError(denied.content);
              const afterDirectories = [...(invocationPermissionContext.getAdditionalDirectories?.() ?? invocationPermissionContext.additionalDirectories ?? [])];
              if (canonicalStringify([...new Set(beforeDirectories)].sort()) !== canonicalStringify([...new Set(afterDirectories)].sort())) {
                const sealedDirectory = resolution.directorySeal?.pathFor?.(resolution.approvedDirectory) ?? resolution.approvedDirectory;
                const storedDirectory = isWindows ? afterDirectories.find(directory =>
                  caseFoldForMatch(foldCanonicalPathSeparators(directory)) === caseFoldForMatch(foldCanonicalPathSeparators(sealedDirectory))) : withLocalityDecision(() => {
                  const approvedIdentity = caseFoldForMatch(canonicalizePathForMatch(resolution.approvedDirectory));
                  return afterDirectories.find(directory =>
                    caseFoldForMatch(canonicalizePathForMatch(directory)) === approvedIdentity);
                });
                if (storedDirectory === undefined) throw new Error("Approved directory was not added to the active scope");
                services.approvalGate!.recordApprovedDirectoryMutation(resolution.approvalDecision,
                  { from: beforeDirectories, to: afterDirectories, directory: storedDirectory, scope: resolution.scope });
              }
            }
            return resolution.approvalDecision;
          },
        };
      }
      if (rationaleResumeContext && behavior === undefined) {
        return { allowed: false, result: await returnRationaleResumeBlock(
          "current directory decision no longer matches the sealed action", finalInput, directoryPermission) };
      }
      const auditDirectoryToolCall = auditCurrentToolCall;
      type DirectoryAuditPermission = PermissionCheckResult | { decision: "deny"; reason: string; provenance?: never };
      if (services.approvalGate && !headless) {
        // Only a card that asks for a write outside the allowed folders takes part in the turn's record of denials; a read, a
        // network request or any other reason asks again.
        const asksOutsideWrite = (invocationCategory === "write" || invocationCategory === "shell")
          && (outOfAllowedTarget.outsideWrite === true || (memoryRequest?.paths ?? []).some(({ lexical, canonical, runtimePath, effect }) => effect === "write"
            && !isPathAllowed(directoryKey(lexical, caseFoldForMatch(foldCanonicalPathSeparators(runtimePath ?? canonical))), { directories: directoryScope })));
        // The user already denied this exact call in this turn: refuse it without asking again.
        const deniedCall = deniedCallKey({
          source, toolName: toolUse.name, input: finalInput, pathFields: tool.pathFields ?? [], cwd: executionCwd, canonicalTargets,
          terminal: terminalScope,
        });
        if (asksOutsideWrite && deniedEarlierInTurn(deniedCall)) {
          const msg = t("be_executor.approvalDeniedEarlierInTurn", { name: toolUse.name });
          const durationMs = Date.now() - startTime;
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
          await auditDirectoryToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime,
            refusal("user denied this call earlier in the turn", HOST_PROVENANCE), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
          return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs }) };
        }
        type PermissionCheckResult = DirectoryAuditPermission;
        type DirectoryAuditArgs<Args extends AuditToolCallArgs = AuditToolCallArgs> = {
          [Index in keyof Args]: Index extends "8" ? PermissionCheckResult : Args[Index];
        };
        const auditCurrentToolCall = (...args: DirectoryAuditArgs): Promise<void> => {
          const [sid, name, source, trust, input, output, isError, started, permission, ...rest] = args;
          const auditedPermission = permission.provenance === undefined ? refusal(permission.reason, RULE_PROVENANCE)
            : permission.decision === "ask" ? refusal(output, HOST_PROVENANCE) : permission;
          return auditDirectoryToolCall(sid, name, source, trust, input, output, isError, started, auditedPermission, ...rest);
        };
        const approvalFailureOutcome = (decision: ApprovalDecision, name: string, permission: typeof dirLayerResult) => {
          const failure = getApprovalFailureOutcome(decision, name);
          if (failure !== null) return failure;
          if (permission.decision === "deny" && !isAnsweredApprovalDenial(decision)) return { content: permission.reason, permission };
          dirLayerResult = refusal(permission.reason, answeredApprovalProvenance(decision));
          return null;
        };
        const resolveUserOwnedSurfaceApproval = async (input: Parameters<typeof resolveSurfaceApproval>[0]) => {
          const resolution = await resolveSurfaceApproval(input);
          if (resolution.provenance === undefined || !resolution.decision.choice.startsWith("deny")) return resolution;
          return { ...resolution, permission: refusal(resolution.permission.reason, resolution.provenance) };
        };
        const directorySignal = directoryApprovalSignal(behavior?.abortSignal);
        const authority = directoryGrantGuard(directorySignal);
        const cwdCurrent = () => !shellApprovalDirectory?.held || shellApprovalDirectory.hold();
        const grantGuard = shellApprovalDirectory === undefined ? authority : {
          isCurrent: () => withLocalityDecision(() => (authority?.isCurrent() ?? true) && cwdCurrent()),
          refresh: async () => (await authority?.refresh()) ?? true,
        };
        const denyCardGrant = (reason?: string) => denyDirectoryGrant(directorySignal, reason ?? (!cwdCurrent()
          ? "The shell working directory changed or could not be verified. Request authorization again." : undefined));
        // The folder card shows the same rule-classifier grade as the tool card; with no grade the dock would fall back to "every shell is HIGH".
        const ownerPluginSandboxRoot = tool.pluginId ? resolveOwnerPluginSandboxRoot(tool.pluginId) : undefined;
        const directoryRuleVerdict = dirLayerResult.reviewer?.verdict === undefined && !isDirectRuleAsk(dirLayerResult.reasonCode) && !dirLayerResult.pipelineRequest?.userOwnedSurface
          ? approvalCardRuleVerdict(classifyApprovalRuleVerdict({
              toolName: toolUse.name, source: source as ToolSource, category: invocationCategory,
              pathFields: tool.pathFields ?? [], finalInput, approvalCacheKey, executionCwd,
              allowedDirectories: invocationAllowedScope.directories,
              sensitivePathsAdjacent: requestSensitivePathPattern ? [requestSensitivePathPattern] : [],
              context: invocationPermissionContext,
              sandboxAttestation: { ...(ownerPluginSandboxRoot ? { ownerPluginSandboxRoot } : {}) },
              mcpServerId: tool.mcpServerId, workerId: tool.workerId, pluginId: tool.pluginId, hostShellExecutionPlan,
            }).verdict, dirLayerResult.forceModal === true, permissionFloorCode(dirLayerResult.reasonCode), dirLayerResult.pipelineRequest?.competingFloor?.code)
          : undefined;
        const approvalRequest = {
          ...(commandRoute === undefined ? {} : { commandRoute }),
          ...(directoryRuleVerdict === undefined ? {} : { ruleVerdict: directoryRuleVerdict }),
          id: directoryRequestId,
          invocationToolUseId: toolUse.id,
          ...(behavior === undefined ? {} : { onSettled: (answer: ApprovalDecision) => {
            assertIssuedConversationShellRoute(hostShellExecutionPlan);
            admitApprovalAnswer(answer, { requestId: directoryRequestId, toolName: toolUse.name, toolUseId: toolUse.id });
            services.invocationTerminal.selectRationaleDenial(answer, dirLayerResult.reason);
          } }),
          ...(invocationPermissionContext.conversationAnswers && grantedWork !== undefined
            ? { answerSessionId: () => invocationPermissionContext.conversationAnswers?.sessionIds().at(-1) } : {}),
          ...((dirLayerResult.forceModal === true)
            ? {
                allowedChoices: grantedWork === "edit" && dirLayerResult.pipelineRequest?.conversationOffered
                  ? ["allow-once", "allow-session", "deny-once"] as const : ["allow-once", "deny-once"] as const,
                durableApprovalRecordAllowed: false as const,
                forceExplicit: true as const,
              }
            : {}),
          category: "tool" as const,
          kind: "out-of-allowed-dir" as const,
          toolName: toolUse.name,
          toolCategory: invocationCategory,
          // Same conversation attribution as the Layer 3 tool ask — a
          // directory-confirm modal blocks a specific conversation too.
          ...(sessionId === undefined || invocationPermissionContext.unattributedApproval ? {} : { sessionId }),
          // Host-only; the gate keeps it out of the renderer payload.
          ...(remoteControllerOrigin === undefined
            ? {}
            : { remoteControllerOrigin, remoteControllerAuthority: invocationPermissionContext.remoteControllerAuthority }),
          args: finalInput,
          reason: approvalReasonPrefix
            ? `${approvalReasonPrefix} ${dirLayerResult.reason}`
            : dirLayerResult.reason,
          source: source as ToolSource,
          ...(source === "plugin" && tool.pluginId ? { sourcePluginId: tool.pluginId } : {}),
          createdAt: Date.now(),
          target: approvalTargetFor(outOfAllowedTarget.filePath, outOfAllowedTarget.realPath),
          ...approvalTargetAbsence(toolUse.name, source, { filePath: outOfAllowedTarget.filePath }, executionCwd),
          ...approvalReasonFields(dirLayerResult, { fileTarget: invocationCategory !== "shell", shell: invocationCategory === "shell", commandText: { command: finalInput.command, powerShell: isCanonicalPowerShellTool(tool) }, folderCard: true }),
          ownerUnattended: startedOnCommandLine(invocationPermissionContext.start),
          ...(dirLayerResult.forceModal === true ? { forceExplicit: true as const } : {}),
          sensitivePathPattern: requestSensitivePathPattern,
          ...(hostShellExecutionPlanAudit === undefined ||
              invocationPermissionContext.disposableSubstrate !== undefined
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
            : { executionPlan: hostShellExecutionPlanAudit }),
          ...mcpIsolationCardFact(tool),
          evaluationContext: makeDirectoryEvaluationContext({
            pathFields: reviewerPathFields,
            targetFilePaths: [outOfAllowedTarget.filePath],
            sensitivePathsAdjacent: validation.adjacencyWarnings,
          }),
          outOfAllowedDir: {
            candidatePath: outOfAllowedTarget.filePath,
            ...(outOfAllowedTarget.outsidePaths === undefined ? {} : { outsidePaths: outOfAllowedTarget.outsidePaths }),
            suggestedParent,
            currentAllowed: directoryScope,
            adjacencyWarnings: validation.adjacencyWarnings,
          },
          trustOrigin,
          // Propagate approvalCacheKey so renderer record key
          // matches dispatchReviewer lookup key — end-to-end symmetry.
          ...(approvalCacheKey ? { approvalCacheKey } : {}),
          approvalMemory,
          ...browserApprovalCardFacts(tool, approvalMemory),
          ...hostTerminalApprovalFacts(tool, approvalMemory, finalInput.command),
          ...(processCwd === undefined ? {} : { processCwd }),
          ...userOwnedSurfaceCardFacts(dirLayerResult),
        };
        const permissionHook = await runScriptHook(services.scriptHookManager, "perm", toolUse.name, source,
          invocationCategory, finalInput, sessionId, invocationPermissionContext, tool.mcpServerId, tool.pluginId,
          undefined, undefined, tool.pluginGeneration !== undefined, directorySignal);
        if (permissionHook.decision === "deny") {
          const reason = permissionHook.reason;
          const denied = scriptHookRefusal(permissionHook);
          await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, reason, true, startTime,
            denied, Infinity, invocationPermissionContext, invocationCategory, executionCwd, undefined, undefined,
            hookChainFromDispatch("perm", permissionHook));
          return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: reason, is_error: true, hostRefused: true, durationMs: Date.now() - startTime }) };
        }
        const finishDirectoryDenial = async (decision: ApprovalDecision, surfaceRefused = false) => {
          if (isHostApprovalCancelledDecision(decision)) {
            const classified = decision.rememberPattern === undefined ? undefined : getApprovalFailureOutcome(decision, toolUse.name) ?? undefined;
            return { allowed: false as const, approvalDecision: decision, result: await cancelDirectoryGrant(directorySignal, classified) };
          }
          const hostFailure = surfaceRefused ? { content: dirLayerResult.reason, permission: dirLayerResult }
            : approvalFailureOutcome(decision, toolUse.name, dirLayerResult);
          const deniedPermission = hostFailure?.permission ?? { ...dirLayerResult, decision: "deny" as const };
          if (asksOutsideWrite && !isHostApprovalRejectedDecision(decision) && deniedPermission.provenance.kind === "answered") noteDeniedInTurn(deniedCall);
          const msg = hostFailure?.content ?? (
            t("be_executor.dirPolicyUserDenied", { name: toolUse.name, filePath: outOfAllowedTarget.filePath })
            + buildPolicyDenialGuidance({
              rule: "allowed-directories/denied",
              operand: outOfAllowedTarget.filePath,
              retry: "grant",
              alternative: "retarget-under-authorized-directory",
              allowedDirectories: directoryScope,
              readsUnfenced: !blockReadsOutsideWorkingDirectories,
            })
          );
          const durationMs = Date.now() - startTime;
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
          await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime,
            deniedPermission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
          return { allowed: false as const, approvalDecision: decision, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs }) };
        };
        assertIssuedConversationShellRoute(hostShellExecutionPlan);
        let decision;
        try {
          await auditCurrentPermissionAsk(
            toolUse.name,
            source,
            invocationCategory,
        finalInput,
            dirLayerResult,
            executionCwd,
            invocationPermissionContext,
            outOfAllowedTarget.filePath,
          );
          const approvalPort: Pick<ApprovalPort, "requestAndWait"> = services.approvalGate;
          decision = await approvalPort.requestAndWait(bindPendingAnswerRequest({
            ...approvalRequest,
            ...(hostShellExecutionPlan === undefined ? {} : { hostShellExecutionPlan }),
            // A directory confirm parks the turn exactly like a tool ask does.
            ...(directorySignal === undefined ? {} : { abortSignal: directorySignal }),
          }, directoryCard));
        } catch (approvalErr) {
          if (grantGuard && !grantGuard.isCurrent()) {
            return { allowed: false, result: await denyCardGrant() };
          }
          const msg = t("be_executor.dirPolicyError", { name: toolUse.name, error: errorMessage(approvalErr) });
          const durationMs = Date.now() - startTime;
          emitToolStart(callbacks, toolUse.name, finalInput, meta);
          callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
          await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, dirLayerResult, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
          return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, durationMs }) };
        }
        if (!directorySignal?.aborted) assertIssuedConversationShellRoute(hostShellExecutionPlan);
        admitApprovalAnswer(decision, { requestId: approvalRequest.id, toolName: toolUse.name, toolUseId: toolUse.id });

        // Keep a settled refusal even if Stop overtakes the runner's continuation.
        if (decision.choice.startsWith("deny")) return finishDirectoryDenial(decision);
        if (directorySignal?.aborted) {
          return { allowed: false, result: await denyDirectoryGrant(directorySignal) };
        }
        if (grantGuard && !grantGuard.isCurrent()) {
          return { allowed: false, result: await denyCardGrant() };
        }
        // The one rule for answered cards (pending-answer-policy.ts): a sibling stage's "Allow for this run" leaves the answer standing.
        personAnswerStands(directoryCard, decision);
        const verdict = directoryCard.verdict;
        if (verdict?.kind !== "stands") {
          const reason = verdict?.kind === "recheck-failed" ? verdict.reason
            : verdict?.kind === "denied" ? verdict.fresh.reason
              : verdict?.kind === "stale" ? t("be_executor.answerQuestionChanged") : "Permission policy changed during approval.";
          const denied = refusal(reason, verdict?.kind === "recheck-failed" ? HOST_PROVENANCE : RULE_PROVENANCE);
          await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, denied.reason, true, startTime, denied, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
          return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: denied.reason, is_error: true, hostRefused: true, durationMs: Date.now() - startTime }) };
        }
        const directoryAnswer = verdict.proof;
        const surfaceResolution = await resolveUserOwnedSurfaceApproval({ manager, gate: services.approvalGate, permission: dirLayerResult, decision,
          answer: directoryAnswer, action: directoryAction, uses: directoryUses, request: { ...approvalRequest, abortSignal: directorySignal }, sessionId,
          review: async permission => await dispatchReviewerForInteractiveAuto(manager, toolUse.name, source, invocationCategory, reviewerPathFields, finalInput, directoryScope, [], invocationPermissionContext, makeDirectoryEvaluationContext({ pathFields: reviewerPathFields, targetFilePaths: [outOfAllowedTarget.filePath] }), {}, callbacks, meta, approvalPurpose, hostShellExecutionPlan, directorySignal, auditInput, sessionId, permission) ?? permission,
        }).catch(async (error: unknown) => {
          if (!grantGuard || grantGuard.isCurrent()) throw error;
          return { denied: await denyCardGrant() };
        });
        if ("denied" in surfaceResolution) return { allowed: false, result: surfaceResolution.denied };
        dirLayerResult = surfaceResolution.permission;
        if (surfaceResolution.decision.choice.startsWith("deny")) {
          return finishDirectoryDenial(surfaceResolution.decision, surfaceResolution.provenance !== undefined);
        }
        if (grantGuard && !grantGuard.isCurrent()) {
          return { allowed: false, result: await denyCardGrant() };
        }
        if (!sealsHold(fileTargetSeal)) return { allowed: false, result: await denyFileTargets(changedTargetReason) };
        const { refusal: saveRefusal } = await saveStandingAnswerRule(directoryCard, decision);
        if (saveRefusal !== undefined) return { allowed: false, result: await denyCardGrant(saveRefusal) };
        decision = surfaceResolution.decision;
        // Every folder grant below is made on the card's standing answer, spent once.
        if (spendStandingAnswer(directoryAnswer, "directory-grant", directoryAction) === undefined) {
          return { allowed: false, result: await denyCardGrant() };
        }
        // Keep an issued policy allow intact for later rechecks.
        const approvedPermissionResult = surfaceResolution.answer === undefined ? dirLayerResult
          : answeredPermission({ ...dirLayerResult, decision: "allow", reason: "The user approved this exact invocation." }, decision);
        // No remembered grant is kept while boot refuses the home folder (the card already answers once with a notice); an
        // allow-always that still arrives applies once, to the exact target.
        const persistRefused = decision.choice === "allow-always" && isAveHomeConfigurationRefused(aveHome());
        if (persistRefused) log.warn(`folder grant for ${toolUse.name} applied once: ${new AveHomeConfigurationRefusedWriteError(aveHome(), "remember this folder grant").message}`);
        const approvedDirectory = decision.choice === "allow-always" && !persistRefused
          ? (typeof decision.rememberPattern === "string" && decision.rememberPattern.length > 0
              ? decision.rememberPattern
              : suggestedParent ?? outOfAllowedTarget.filePath)
          : outOfAllowedTarget.filePath;
        const grantsSessionDirectory = decision.choice === "allow-session" && !isDirectRuleAsk(dirLayerResult.reasonCode);
        const grantedDirectory = grantsSessionDirectory ? suggestedParent ?? outOfAllowedTarget.filePath : approvedDirectory;
        // The card approves this directory as it resolves now; each grant commit verifies it again.
        let directorySeal: TargetSeal | undefined;
        if (windowsObligationsApply()) {
          try {
            directorySeal = withLocalityDecision(() => {
              assertFileTargetsUnchanged();
              const expected = observeWindowsTarget(grantedDirectory);
              return {
                pathFor: (path) => path === grantedDirectory ? expected.path : undefined,
                verify: () => withLocalityDecision(() => assertWindowsTarget(expected, observeWindowsTarget(grantedDirectory))),
              };
            });
          } catch { return { allowed: false, result: await denyFileTargets(changedTargetReason) }; }
        }
        if (decision.choice === "allow-always" && !persistRefused) {
          await services.auditWriter.auditPermissionGrant({
            toolName: toolUse.name,
            source,
            category: invocationCategory,
            directory: approvedDirectory,
            grantLifetime: "always",
            permissionContext: invocationPermissionContext,
            provenance: approvedPermissionResult.provenance,
            audit: currentAuditMetadata(),
          });
          let lifecycle: PermissionDirectoryLifecycle | undefined;
          try {
            lifecycle = services.workspaceRootLifecycleProvider();
          } catch {
            lifecycle = undefined;
          }
          let dirResult: Awaited<ReturnType<typeof dispatchPermissionDirCommand>>;
          let publishScope: (() => void) | undefined;
          let scopePreparationFailed = false;
          const scopeAuthority = isWindows ? {
            refresh: async () => grantGuard === undefined || await grantGuard.refresh(),
            isCurrent: () => {
              if (grantGuard && !grantGuard.isCurrent()) return false;
              try {
                publishScope = prepareWindowsDirectoryGrant(directorySeal, () => prepareApprovedDirectories([
                  approvedDirectory, ...(invocationScopePaths ?? approvedPermissionResult.pipelineRequest?.paths?.map(path => path.canonical) ?? []),
                ]));
                return true;
              } catch {
                scopePreparationFailed = true;
                return false;
              }
            },
          } : grantGuard;
          try {
            if (grantGuard) await refreshApprovalPersistence(grantGuard);
            assertApprovalPersistenceCurrent(scopeAuthority);
            dirResult = lifecycle
              ? await dispatchPermissionDirCommand({
                  verb: "allow",
                  path: approvedDirectory,
                  session: false,
                  acknowledgeWarnings: true,
                }, undefined, lifecycle, scopeAuthority)
              : { ok: false as const, error: "workspace lifecycle unavailable" };
            assertApprovalPersistenceCurrent(grantGuard);
          } catch (error) {
            if (!(error instanceof ApprovalPersistenceError)) throw error;
            if (scopePreparationFailed || !grantStillSealed(directorySeal)) return { allowed: false, result: await denyFileTargets(changedTargetReason) };
            return { allowed: false, result: await denyCardGrant() };
          }
          if (!dirResult.ok || dirResult.verb !== "allow") {
            const msg = t("be_executor.dirPolicySaveFailed", { name: toolUse.name, error: dirResult.ok ? "unexpected result" : dirResult.error });
            const durationMs = Date.now() - startTime;
            emitToolStart(callbacks, toolUse.name, finalInput, meta);
            callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
            await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, hostRefusalOfApproval(`folder rule save failed: ${dirResult.ok ? "unexpected result" : dirResult.error}`, approvedPermissionResult.provenance), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
            return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs }) };
          }
          publishScope?.();
          return { allowed: true, approvalDecision: decision, approvedDirectory, scope: "always", permissionResult: approvedPermissionResult, humanApproved: surfaceResolution.answer, directorySeal };
        }
        if (grantsSessionDirectory) {
          // Mirror allow-always' persist convention so the permission
          // audit trail records the directory addition; the caller's
          // onSessionDirectoryGrant callback then keeps the in-memory
          // ConversationLoop scope in sync. `session: true` ensures
          // settings.json is NOT mutated — the grant dies with the
          // conversation. Widen to suggestedParent (when present) so
          // the next tool call in the same conversation hitting a
          // sibling path under the same directory passes Layer 1
          // without re-prompting.
          const sessionScopePath = grantedDirectory;
          const dirResult = await dispatchPermissionDirCommand({
            verb: "allow",
            path: sessionScopePath,
            session: true,
            acknowledgeWarnings: true,
          });
          if (grantGuard && !grantGuard.isCurrent()) {
            return { allowed: false, result: await denyCardGrant() };
          }
          if (!dirResult.ok || dirResult.verb !== "allow") {
            const msg = t("be_executor.dirPolicySessionRegFailed", { name: toolUse.name, error: dirResult.ok ? "unexpected result" : dirResult.error });
            const durationMs = Date.now() - startTime;
            emitToolStart(callbacks, toolUse.name, finalInput, meta);
            callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
            await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, hostRefusalOfApproval(`session folder registration failed: ${dirResult.ok ? "unexpected result" : dirResult.error}`, approvedPermissionResult.provenance), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
            return { allowed: false, result: withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs }) };
          }
          return { allowed: true, approvalDecision: decision, approvedDirectory: sessionScopePath, scope: "session", permissionResult: approvedPermissionResult, humanApproved: surfaceResolution.answer ?? directoryAnswer, directorySeal };
        }
        // allow-once: turn-scope, no persistence, narrowest path.
        return { allowed: true, approvalDecision: decision, approvedDirectory, scope: "turn", permissionResult: approvedPermissionResult, humanApproved: surfaceResolution.answer ?? directoryAnswer, directorySeal };
      }

      throw new Error("Human approval requires an available approval surface");

    };

    const invocationDirectoryGrants = new Set<string>();
    let approvedShellDirectories: readonly string[] | undefined;
    const prepareApprovedDirectories = (additions: readonly string[]): (() => void) => {
      const fresh = invocationPermissionContext.getAdditionalDirectories?.() ?? baseAdditionalDirectories;
      const roots = [...fresh, ...invocationDirectoryGrants, ...additions];
      const allowed = buildAllowedScope(roots, executionCwd, jobFolderOnly);
      const runtime = buildRuntimeAllowedDirectories(roots, executionCwd, jobFolderOnly);
      const shell = hostShellExecutionPermitBinding ? canonicalizeHostShellAllowedDirectories(runtime) : undefined;
      return () => {
        for (const path of additions) invocationDirectoryGrants.add(path);
        invocationAllowedScope = allowed;
        invocationRuntimeAllowedDirectories = runtime;
        approvedShellDirectories = shell;
      };
    };
    const prepareWindowsDirectoryGrant = (directorySeal: TargetSeal | undefined, prepare?: () => () => void) =>
      withLocalityDecision(() => {
        assertFileTargetsUnchanged();
        directorySeal?.verify();
        return prepare?.();
      });
    const applyApprovedDirectory = (approvedDirectory: string): void => {
      invocationDirectoryGrants.add(approvedDirectory);
      // Re-read fresh: an earlier tool in the same ordered executeAll run may
      // have just resolved its own out-of-allowed-dir dialog and mutated the
      // conversation loop's session/turn lists. Spreading from
      // `baseAdditionalDirectories` (executeOne-entry snapshot) would silently
      // drop that grant — read-side is fresh via getAdditionalDirectories but
      // write-side must also be fresh for symmetry. (architect 2-round Q1)
      const fresh: readonly string[] =
        invocationPermissionContext.getAdditionalDirectories?.()
        ?? baseAdditionalDirectories;
      invocationAllowedScope = buildAllowedScope([...fresh, ...invocationDirectoryGrants], executionCwd, jobFolderOnly);
      invocationRuntimeAllowedDirectories = buildRuntimeAllowedDirectories(
        [...fresh, ...invocationDirectoryGrants],
        executionCwd,
        jobFolderOnly,
      );
    };

    // What a card of this call is about: creating and editing files is one work, a patch that deletes and any other file tool its own.
    const patchDeletes = approvalMemory?.kind === "key" && approvalMemory.key.startsWith("apply_patch-delete:");
    const grantedWork = isCanonicalBashTool(tool) || isCanonicalPowerShellTool(tool) ? "command"
      : !isCanonicalFileTool(tool) || invocationCategory !== "write" ? undefined
      : patchDeletes ? "apply_patch-delete" : isProjectFileEdit({ name: tool.name, source }) ? "edit" : tool.name;

    // Propagate the user's grant lifetime choice up to the conversation
    // loop. The local `applyApprovedDirectory` only widens the *current*
    // invocation's scope; without these callbacks the grant would not
    // outlive this single tool call — the exact "한 번만 허용 = 1 tool
    // call" bug being fixed here. Fail-loud on missing callback: silently
    // dropping a grant is exactly the bug class this refactor eliminates,
    // so we log and degrade conservatively (session → turn) rather than
    // pretending the propagation succeeded.
    const propagateGrantScope = async (
      approvedDirectory: string,
      scope: "turn" | "session" | "always",
      provenance: DecisionProvenance,
      directorySeal: TargetSeal | undefined,
      signal = abortSignal,
      prepare?: () => () => void,
    ): Promise<ToolResult | undefined> => {
      const prepareAndPublish = (commit?: (directory: string) => void): Promise<ToolResult> | undefined => {
        let publish: (() => void) | undefined;
        try { publish = prepareWindowsDirectoryGrant(directorySeal, prepare); }
        catch { return denyFileTargets(changedTargetReason); }
        publish?.();
        commit?.call(invocationPermissionContext, approvedDirectory);
      };
      // The workspace lifecycle already audited and committed the persistent grant.
      if (scope === "always") return;
      const { onSessionDirectoryGrant, onTurnDirectoryGrant } = invocationPermissionContext;
      const commit = scope === "session" && onSessionDirectoryGrant
        ? (directory: string) => grantedWork === undefined ? onSessionDirectoryGrant(directory) : onSessionDirectoryGrant(directory, grantedWork)
        : onTurnDirectoryGrant;
      if (!commit) {
        log.warn(`[permission-scope] ${scope} grant for ${approvedDirectory} will not survive this tool call; no callback is wired`);
      }
      const lifetime = scope === "session" && !onSessionDirectoryGrant ? "degraded-to-turn" : scope;
      if (commit && lifetime === "degraded-to-turn") {
        log.error(`[permission-scope] session callback unwired; applying ${approvedDirectory} to the turn`);
      }
      const guard = directoryGrantGuard(signal);
      if (guard && !guard.isCurrent()) return denyDirectoryGrant(signal);
      if (commit) {
        await services.auditWriter.auditPermissionGrant({
          toolName: toolUse.name,
          source,
          category: invocationCategory,
          directory: approvedDirectory,
          grantLifetime: lifetime,
          permissionContext: invocationPermissionContext,
          provenance,
          audit: currentAuditMetadata(),
        });
      }
      try {
        if (guard) await refreshApprovalPersistence(guard);
        assertApprovalPersistenceCurrent(guard);
      } catch (error) {
        if (!(error instanceof ApprovalPersistenceError)) throw error;
        return denyDirectoryGrant(signal);
      }
      if (isWindows) return prepareAndPublish(commit);
      if (!grantStillSealed(directorySeal)) return denyFileTargets(changedTargetReason);
      commit?.call(invocationPermissionContext, approvedDirectory);
    };

    if ((hostShellToolName === "bash" || hostShellToolName === "powershell") && hostShellExecutionPlan !== undefined
      && !isWindowsContainerShell(hostShellExecutionPlan) && invocationPermissionContext.disposableSubstrate === undefined
      && !brokeredHostShellRouteSelected() && typeof finalInput.command === "string") {
      const hostRead = !disposableShellRouteSelected()
        && (isOrdinaryHostShellPlan(hostShellExecutionPlan) || hostShellToolName === "bash" && isVerifiedGitBashReadPlan(hostShellExecutionPlan))
        && !invocationPermissionContext.headless && finalInput.run_in_background !== true
        ? { sessionId, approvedRoots: [executionCwd, ...invocationRuntimeAllowedDirectories],
          canRead: (paths: readonly VerifiedReadPath[]) => canReadVerifiedShellPaths(paths, executionCwd,
          invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories) }
        : undefined;
      verifiedShellCommand = await prepareVerifiedShellCommand({ command: finalInput.command, dialect: hostShellToolName,
        cwd: resolveHostShellWorkingDirectory(executionCwd, typeof finalInput.cwd === "string" ? finalInput.cwd : undefined) }, hostShellExecutionPlan, abortSignal, hostRead);
      if (abortSignal?.aborted) return withHostShellExecutionPlan(await returnUserAbort(abortDeps(finalInput)));
    }

    assertIssuedConversationShellRoute(hostShellExecutionPlan);

    // A broker capability names a Linux guest namespace. Host shell discovery,
    // environment snapshots, and temporary-home preparation describe the
    // controller process instead, so they cannot qualify or reject this route.
    if (
      hostShellToolName === "bash" &&
      hostShellExecutionPlan &&
      typeof finalInput.command === "string" &&
      !brokeredHostShellRouteSelected()
    ) {
      try {
        if (finalInput.cwd !== undefined && typeof finalInput.cwd !== "string") throw new Error("Shell cwd must be a string");
        preparedShellInvocation = prepareShellInvocation({
          command: finalInput.command, requestedCwd: finalInput.cwd as string | undefined,
          executionCwd, resolvedCwd: resolveHostShellWorkingDirectory(executionCwd, finalInput.cwd as string | undefined),
          toolUseId: toolUse.id, plan: hostShellExecutionPlan,
          verifiedShellCommand: requiresVerifiedHostReadDecision(verifiedShellCommand) ? undefined : verifiedShellCommand,
        }, abortSignal, disposableShellRouteSelected() ? undefined : takeWaitingShell(sessionId, {
          cwd: resolveHostShellWorkingDirectory(executionCwd, finalInput.cwd as string | undefined), plan: hostShellExecutionPlan,
          background: finalInput.run_in_background === true, verified: verifiedShellCommand !== undefined,
        }));
        invocationPermissionContext.windowsNativeInvocation = preparedShellFacts(preparedShellInvocation).windowsNativeInvocation;
      } catch (error) {
        const msg = `Shell preparation failed: ${errorMessage(error)}`;
        const durationMs = Date.now() - startTime;
        emitToolStart(callbacks, toolUse.name, finalInput, meta);
        callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
        await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, refusal(msg, HOST_PROVENANCE), Infinity, invocationPermissionContext, invocationCategory, executionCwd);
        return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, durationMs });
      }
    }

    if (hostShellToolName === "powershell" && isWindowsContainerShell(hostShellExecutionPlan)
      && invocationPermissionContext.disposableSubstrate === undefined && !brokeredHostShellRouteSelected()
      && typeof finalInput.command === "string") {
      const cwd = resolveHostShellWorkingDirectory(executionCwd, typeof finalInput.cwd === "string" ? finalInput.cwd : undefined);
      invocationPermissionContext.windowsNativeInvocation = prepareWindowsNativeInvocation(finalInput.command, cwd, "powershell",
        [executionCwd, cwd, ...invocationRuntimeAllowedDirectories]);
      const tooLong = isWindows
        ? containedCommandLengthRefusal(finalInput.command, hostShellExecutionPermitBinding?.cwdIdentity?.realpath ?? cwd) : undefined;
      if (tooLong !== undefined) invocationPermissionContext.admissionDenial ??= { code: "contained-command-length", reason: tooLong };
    }

    // Path containment runs on the SHAPE of the call — "this invocation carries
    // a command string" — not on the risk verdict derived from it. Gating on
    // `invocationCategory === "shell"` made the sensitive-path hard block and
    // the allowed-directory check reachable only for commands the classifier
    // had already decided were dangerous, so every way to get a mutating
    // command classified `read` was also a way to erase containment. A low-risk
    // judgement is never a reason to skip a control documented as
    // unoverridable.
    // Canonical lifecycle calls consume only a shell handle. Extra properties
    // are data, while their shell category still requires authorization.
    // Broker requests carry guest paths. Reinterpreting them through host path
    // containment would turn valid /git, /tmp, or /logs operands into desktop
    // directory prompts. The exact one-shot grant and broker protocol schema
    // validate the guest request at execution time.
    let verifiedTraversalRequired: string | undefined;
    const refuseShellPath = async (violation: ShellPathPolicyViolation): Promise<ToolResult> => {
      const msg = t("be_executor.shellPathPolicyBlock", { name: toolUse.name, reason: violation.reason })
        + buildPolicyDenialGuidance({
          rule: `shell-path-policy/${violation.kind}`,
          operand: violation.candidate ?? violation.path,
          retry: "never",
          // Only a boundary verdict is about scope. A recursive-traversal or
          // dynamic-path refusal is about the command's shape, and naming
          // directories there sends the model to re-target instead of to
          // rewrite.
          alternative: violation.kind === "sandbox-boundary"
            ? "retarget-under-authorized-directory"
            : violation.kind === "sensitive-path"
              ? "path-never-readable"
              : "restructure-command",
          allowedDirectories: invocationAllowedScope.directories,
          readsUnfenced: !blockReadsOutsideWorkingDirectories,
        });
      const durationMs = Date.now() - startTime;
      const blockedPermission: PermissionCheckResult = {
        decision: "deny", provenance: RULE_PROVENANCE,
        reason: violation.reason,
        denyReasons: [
          { reason: "shell-path-policy", source: "directory-policy" },
        ],
      };
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, blockedPermission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    };
    // Each path is asked for or granted once per call, and a call has a last question.
    const answeredPaths = new Set<string>();
    const answeredRoots = new Set<string>();
    if (canonicalBrokerLifecycleTool === undefined && hasShellCommandArgument(finalInput) && !brokeredHostShellRouteSelected()) {
      while (true) {
        let shellPathViolation: ShellPathPolicyViolation | null = null;
        if (hostShellToolName === "powershell") {
          const resolvedCwd = resolveHostShellWorkingDirectory(executionCwd, typeof finalInput.cwd === "string" ? finalInput.cwd : undefined);
          // Unpinned startup cannot run a native host preflight. The tool repeats
          // this gate after host consent or parses inside the selected container.
          if (!isWindows) {
            const commands = isPowerShellStartupPinned() && !isWindowsContainerShell(hostShellExecutionPlan) ? extractShellCommands(finalInput) : [];
            if (commands.length > 0) {
              const enclosing = hostShellExecutionPlan?.substrate === "mxc" && hostShellExecutionPlan.platform === "darwin"
                && blockReadsOutsideWorkingDirectories && !jobFolderOnly
                ? await discoverEnclosingRepository(executionCwd, resolvedCwd, abortSignal) : undefined;
              shellPathViolation = await findPowerShellCommandPathViolation(commands, resolvedCwd, executionCwd,
                invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories, enclosing?.root, answeredRoots);
            }
          } else if (isPowerShellStartupPinned() && !isWindowsContainerShell(hostShellExecutionPlan)) {
            const commands = extractShellCommands(finalInput);
            const [first] = commands;
            if (first !== undefined) {
              shellPathViolation = await findPowerShellCommandPathViolation(
                commands.length === 1 ? first : commands, resolvedCwd, executionCwd,
                invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories, undefined, answeredRoots,
              );
            }
          } else if (hostShellExecutionPlan !== undefined && !isWindowsContainerShell(hostShellExecutionPlan) && typeof finalInput.command === "string") {
            // The pre-card parse runs in the pinned contained parser; without one, the tool's check after consent is the bound.
            preCardPowerShellParse = await parsePowerShellAstBeforeCard(finalInput.command, resolvedCwd, hostShellExecutionPlan, sessionId, abortSignal);
            if (preCardPowerShellParse !== undefined) {
              const { ast, command } = preCardPowerShellParse;
              shellPathViolation = withLocalityDecision(() => findPowerShellAstPathViolationInDecision(
                ast, resolvedCwd, executionCwd, invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories, command,
                undefined, undefined, undefined, answeredRoots));
            }
          } else if (hostShellExecutionPlan !== undefined && isWindowsContainerShell(hostShellExecutionPlan) && typeof finalInput.command === "string"
            && invocationPermissionContext.disposableSubstrate === undefined && invocationPermissionContext.headless !== true && !ownerAwayTurn
            && registeredUnattendedStageOf(sessionId) === undefined && invocationPermissionContext.admissionDenial?.code !== "contained-command-length"
            && containedPreCardParseWanted(finalInput.command, resolvedCwd)) {
            // The tool refuses a dynamic path operand after consent on this route, so an attended request is refused before its card.
            // The approved run takes this parse instead of launching its own.
            // A variable operand the text proves needs no parser, so the answer does not change with the parser's speed.
            const proven = containedVariableOperandViolation(finalInput.command, resolvedCwd, executionCwd,
              invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories);
            const parsed = proven === undefined
              ? await parsePowerShellAstBeforeCard(finalInput.command, resolvedCwd, hostShellExecutionPlan, sessionId, abortSignal, {
                timeoutSeconds: typeof finalInput.timeoutSeconds === "number" ? finalInput.timeoutSeconds : undefined,
                keep: (running) => {
                  runningPowerShellParse?.stop();
                  runningPowerShellParse = running;
                },
              }) : undefined;
            preCardPowerShellParse = parsed;
            const violation = parsed === undefined ? proven : withLocalityDecision(() => findPowerShellAstPathViolationInDecision(
              parsed.ast, resolvedCwd, executionCwd, invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories, parsed.command, undefined, undefined,
              invocationPermissionContext.windowsNativeInvocation));
            // Only an operand the parser leaves unresolved, or a pipeline target or command that comes from a variable or a subexpression;
            // wildcard, home, provider and location paths keep their card and the refusal after consent.
            if (violation?.kind === "dynamic-path" && (violation.unresolvedOperand === true || violation.fromVariable === true) && violation.parserFailed !== true) {
              const reason = containedDynamicPathReason(violation);
              const prepared = parsed !== undefined && violation.unresolvedOperand === true
                ? await prepareContainedPowerShellVariableRead(parsed, executionCwd, invocationRuntimeAllowedDirectories,
                  typeof finalInput.timeoutSeconds === "number" ? finalInput.timeoutSeconds : undefined, reason, abortSignal)
                : undefined;
              if (prepared && "violation" in prepared && prepared.violation.kind === "sensitive-path") {
                shellPathViolation = prepared.violation;
              } else if (prepared && "analysisCommand" in prepared) {
                releasePowerShellReadPolicy = prepared.dispose;
                invocationPermissionContext.containedPowerShellRead = { command: finalInput.command, cwd: resolvedCwd, analysis: prepared.analysisCommand };
              } else {
                invocationPermissionContext.admissionDenial = { code: "contained-dynamic-path", reason };
              }
            }
          }
        } else {
          // A command typed into a terminal runs in the directory that
          // terminal's shell reported (sealed with its approval scope), so
          // its relative operands resolve there, as a bash `cwd` would.
          const pathPolicyInput = isCanonicalTerminalRunTool(tool)
            ? { ...finalInput, cwd: terminalCommandScopeOf(approvalMemory).cwd }
            : finalInput;
          const facts = hostTerminalCommand !== undefined ? withHostCdFaults(undefined, "host-unasked")
            : hostShellAnalysisFacts(preparedShellInvocation, hostShellExecutionPlan);
          const enclosing = hostShellToolName === "bash" && hostShellExecutionPlan?.substrate === "mxc"
            && hostShellExecutionPlan.platform === "darwin" && blockReadsOutsideWorkingDirectories && !jobFolderOnly
            ? await discoverEnclosingRepository(executionCwd,
              resolveHostShellWorkingDirectory(executionCwd, typeof pathPolicyInput.cwd === "string" ? pathPolicyInput.cwd : undefined),
              abortSignal) : undefined;
          // The user's own host terminal is an unsandboxed host shell with no ask of its own before the command runs.
          shellPathViolation = shellPathPolicyViolation(
            pathPolicyInput, executionCwd, invocationRuntimeAllowedDirectories, blockReadsOutsideWorkingDirectories,
            facts === undefined ? facts : { ...facts, answeredRoots, ...(enclosing === undefined ? {} : { enclosingReadRoot: enclosing.root }) },
          );
        }
        if (!shellPathViolation) break;
        if (shellPathViolation.kind === "recursive-traversal" && hostShellExecutionPlan !== undefined && hostShellToolName !== undefined && typeof finalInput.command === "string" &&
            hasVerifiedHostRead(verifiedShellCommand, { command: finalInput.command, dialect: hostShellToolName,
              cwd: resolveHostShellWorkingDirectory(executionCwd, typeof finalInput.cwd === "string" ? finalInput.cwd : undefined) }, hostShellExecutionPlan)) {
          verifiedTraversalRequired = shellPathViolation.reason;
          break;
        }
        if (shellPathViolation.kind === "dynamic-path" || shellPathViolation.kind === "recursive-traversal") {
          try {
            await updateExecutionRoute(shellPathViolation.kind);
          } catch (error) {
            return await returnExecutionRouteFailure(error);
          }
          if (executionRoutePlan?.route === "disposable-container") break;
          if (hostShellToolName === "powershell") {
            // On the host the tool repeats this parse after consent. An unknown operand takes the
            // analysis-limit floor, which admits it; any other unresolved shape is refused before a card.
            if (shellPathViolation.parserFailed || !isWindows || hostShellExecutionPlan?.mode !== "plain") break;
            if (shellPathViolation.unresolvedOperand) {
              invocationPermissionContext.shellAnalysisLimited = true;
              invocationPermissionContext.shellUnresolvedOperand = true;
              if (directoryAuthorization?.permission.pipelineRequest?.shellAnalysisLimited !== true) directoryAuthorization = undefined;
              break;
            }
          } else if (hostShellToolName !== "bash" || typeof finalInput.command !== "string" ||
            !isRecursiveCopyRefusal(finalInput.command, shellPathViolation)) break;
        }
        if (shellPathViolation.kind === "analysis-limit") {
          invocationPermissionContext.shellAnalysisLimited = true;
          break;
        }

        if (
          executionRoutePlan?.route === "disposable-container" &&
          isDisposablePathPolicyRelaxation(shellPathViolation.kind) &&
          (
            shellPathViolation.kind !== "sensitive-path" ||
            executionRoutePlan.disposableCapability?.kind === "workload-broker"
          )
        ) {
          // The current process is the revalidated v1 disposable guest. Only
          // guest namespace scope and analysis uncertainty may defer to its
          // outer confinement. Sensitive and invalid paths remain hard blocks.
          break;
        }

        if (shellPathViolation.kind === "sandbox-boundary" && shellPathViolation.path) {
          const realPath = resolvePathForPolicy(shellPathViolation.path);
          const canonicalPath = caseFoldForMatch(foldCanonicalPathSeparators(realPath));
          const named = shellPathViolation.candidate ?? shellPathViolation.path;
          const isRoot = isFilesystemRootPath(canonicalPath);
          const spent = answeredPaths.has(canonicalPath)
            ? `${named} was already allowed for this command, but it still does not resolve to a place inside an allowed folder. Use a plain path, or keep text that is not a path out of this argument.`
            : answeredPaths.size >= MAX_PATH_QUESTIONS_PER_CALL
              ? `this command names too many folders outside the allowed ones; ${named} was not asked for. Split the command.`
              : isRoot && jobFolderOnly ? shellPathViolation.reason : undefined;
          if (spent !== undefined) return await refuseShellPath({ kind: "sandbox-boundary", reason: spent, candidate: named });
          answeredPaths.add(canonicalPath);
          const dirLayerResult: PermissionCheckResult = {
            decision: "ask", provenance: RULE_PROVENANCE,
            reason: `out-of-allowed-dir: ${shellPathViolation.path} (not in additionalDirectories)`,
            denyReasons: [
              {
                reason: "out-of-allowed-dir",
                source: "directory-policy",
              },
            ],
          };
          const resolution = await requestOutOfAllowedDirectoryAccess(
            { filePath: shellPathViolation.path, canonicalPath, realPath, outsideWrite: shellPathViolation.outsideWrite },
            dirLayerResult,
            null,
            [],
          );
          if (!resolution.allowed) return resolution.result;
          if (resolution.permissionResult) {
            permissionResult = resolution.permissionResult;
            directoryAuthorization = { permission: resolution.permissionResult, humanApproved: resolution.humanApproved,
              ...(resolution.pendingRationale ? { pendingRationale: true, requestHumanApproval: resolution.requestHumanApproval } : {}) };
          }
          if (isRoot) {
            // No folder scope may hold a root, so the answer covers reading it and starting in it, for this call, and records no grant.
            const localRoot = localFilesystemRootKey(realPath);
            if (localRoot !== undefined && (shellPathViolation.outsideWrite === true
              || writesFilesystemRoot(localRoot, resolution.permissionResult?.pipelineRequest?.paths ?? []))) return await refuseShellPath(shellPathViolation);
            if (localRoot !== undefined) answeredRoots.add(localRoot);
            continue;
          }
           if (isWindows) {
             const prepare = () => prepareApprovedDirectories([resolution.approvedDirectory, ...(resolution.permissionResult?.pipelineRequest?.paths ?? []).map(path => path.canonical)]);
             if (!resolution.pendingRationale && resolution.permissionResult?.forceModal !== true && invocationPermissionContext.manualRerun !== true) {
               const denied = await propagateGrantScope(resolution.approvedDirectory, resolution.scope,
                 resolution.permissionResult?.provenance ?? RULE_PROVENANCE, resolution.directorySeal, abortSignal, prepare);
               if (denied) return denied;
             } else {
               try { prepareWindowsDirectoryGrant(resolution.directorySeal, prepare)?.(); }
               catch { return await denyFileTargets(changedTargetReason); }
             }
           } else {
            if (!resolution.pendingRationale && resolution.permissionResult?.forceModal !== true && invocationPermissionContext.manualRerun !== true) {
               const denied = await propagateGrantScope(resolution.approvedDirectory, resolution.scope, resolution.permissionResult?.provenance ?? RULE_PROVENANCE, resolution.directorySeal);
              if (denied) return denied;
            }
            if (!grantStillSealed(resolution.directorySeal)) return await denyFileTargets(changedTargetReason);
            applyApprovedDirectory(resolution.approvedDirectory);
            for (const path of resolution.permissionResult?.pipelineRequest?.paths ?? []) applyApprovedDirectory(path.canonical);
           }
          continue;
        }

        return await refuseShellPath(shellPathViolation);
      }
    }

    // ── Step 2.5: structural shell command pre-validator ────────────
    //
    // One ladder position for "this command string is structurally refused",
    // Bash's execution view owns this structural stage. PowerShell's native
    // AST owns both structural and path admission in the preceding stage.
    // Both complete before approval/permit consumption; no Bash interpretation
    // is applied to PowerShell source.
    //
    // Hooks are allowed to rewrite tool inputs. Validate the final invocation,
    // not the original provider payload, so a hook cannot approve one command
    // and execute another.
    const denyStructuralShellCommand = async (
      msg: string,
      auditReason: string,
    ): Promise<ToolResult> => {
      const durationMs = Date.now() - startTime;
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, { decision: "deny", reason: auditReason, provenance: RULE_PROVENANCE }, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    };
    if (isCanonicalPowerShellTool(tool) && typeof finalInput.command === "string") {
      const refusal = powerShellProgramRefusal(finalInput.command);
      if (refusal !== undefined) return await denyStructuralShellCommand(`PowerShell command blocked: ${refusal}`, refusal);
    }
    if (
      isCanonicalPowerShellTool(tool) &&
      executionRoutePlan?.route === "disposable-container" &&
      typeof finalInput.command === "string"
    ) {
      const structuralReason = await validatePowerShellCommandStructure(finalInput.command);
      if (structuralReason !== null) {
        return await denyStructuralShellCommand(
          `PowerShell command blocked: ${structuralReason}`,
          structuralReason,
        );
      }
    }
    // Boolean, not the type guard: narrowing `tool` to `PowerShellTool` here
    // would widen it to a union for the rest of the function.
    if (
      canonicalBrokerLifecycleTool === undefined &&
      !isCanonicalPowerShellTool(tool) &&
      services.bashAstValidator &&
      executionRoutePlan?.disposableCapability?.kind !== "workload-broker"
    ) {
      const bashResult = services.bashAstValidator.validate(toolUse.name, finalInput, preparedShellInvocation ? { cwd: executionCwd, facts: hostShellAnalysisFacts(preparedShellInvocation, hostShellExecutionPlan) } : undefined);
      const bashAnalysisLimit = bashResult.decision === "deny" && bashResult.patternId === "shell-analysis" &&
        bashResult.reason !== undefined && isShellExecutionAnalysisLimit(bashResult.reason) && hostShellToolName === "bash" &&
        (hostShellExecutionPlan?.mode === "plain" || executionRoutePlan?.route === "disposable-container"
           || isConfinedHostShellExecution(hostShellExecutionPlan, disposableSubstrate));
      if (bashAnalysisLimit) {
        invocationPermissionContext.shellAnalysisLimited = true;
        if (directoryAuthorization?.permission.pipelineRequest?.shellAnalysisLimited !== true) directoryAuthorization = undefined;
      } else if (bashResult.decision === "deny") {
        const msg = bashResult.unknownForm !== undefined
          ? t("be_executor.bashAstUnknownForm", { form: bashResult.unknownForm, patternId: bashResult.patternId ?? "" })
          : t("be_executor.bashAstBlock", { reason: bashResult.reason ?? "", patternId: bashResult.patternId ?? "" })
          + buildPolicyDenialGuidance({
            rule: `bash-ast/${bashResult.patternId ?? "unnamed"}`,
            operand: bashResult.operand,
            retry: "never",
            // Structural: the shape was refused, so a different target is the
            // one retry guaranteed to fail again.
            alternative: "restructure-command",
            allowedDirectories: invocationAllowedScope.directories,
          });
        return await denyStructuralShellCommand(msg, bashResult.reason ?? "bash AST");
      }
      if (bashResult.decision === "warn") {
        log.warn(`${bashResult.reason}`);
      }
    }

    if (preparedShellInvocation && hostShellExecutionPlan?.mode === "os-sandbox") {
      bindPreparedShellExecutableReadPaths(preparedShellInvocation);
    }

    const targetFilePaths = brokeredFileRouteSelected
      ? []
      : extractTargetFilePaths(tool, finalInput, executionCwd);
    const pathEffect = requiredTier(invocationCategory);
    // The one condition for a folder search with nobody here to check each file it opens: a template stage, or any run
    // without a person, which never reads a secret file. The seal below and the file check of the authorization both follow it; Windows refuses one without the other.
    const checksSearchedFiles = canonicalFileTool?.name === "grep_files" && (registeredUnattendedStageOf(sessionId) !== undefined
      || !brokeredFileRouteSelected && nobodyToAsk(invocationPermissionContext));
    const nativeFileWrite = isCanonicalFileTool(tool) && invocationCategory === "write" && !brokeredFileRouteSelected;
    const initialPathJudgment = () => withLocalityDecision(() => {
      const expected = targetFilePaths.map((path) => resolveFileTarget(path));
      canonicalTargets.push(...expected.map(({ target }) => target));
      const sensitiveTarget = brokeredFileRouteSelected ? undefined : PermissionManager.checkPathScope({
        canonicalTargets,
        allowedDirectories: invocationAllowedScope.directories,
        effect: pathEffect,
        blockReadsOutsideWorkingDirectories,
      }).sensitiveHit;
      const inProject = createProjectMembership(executionCwd);
      const linkedTargets = canonicalTargets.flatMap((target) => {
        const { canonicalPath } = approvalTargetFor(target.filePath, target.runtimePath);
        return canonicalPath === undefined ? [] : [{ filePath: target.filePath, canonicalPath, outsideProject: !inProject(target.canonicalPath) }];
      });
      // Exclude the broader directory defaults and per-turn temp grants.
      const rawProjectRoots = nativeFileWrite ? [executionCwd, ...(permissionContext.projectDirectories ?? [])] : [];
      const projectRoots = sanitizeAllowedDirectories(rawProjectRoots);
      const lexicalProjectRoots = rawProjectRoots.map((root) => caseFoldForMatch(foldCanonicalPathSeparators(resolveToolPathForPermission(root, executionCwd))));
      const judgeProjectWrite = (targets: typeof canonicalTargets, roots: readonly string[]): boolean => nativeFileWrite && areProjectWriteTargetsInside(targets,
        lexicalProjectRoots, roots, unsealedRuleSubject?.kind === "edit" ? unsealedRuleSubject.paths : undefined);
      const insideProject = judgeProjectWrite(canonicalTargets, projectRoots);
      const targetKey = (path: string) => path.replaceAll("\\", "/").replace(/^[a-z]:/u, (drive) => drive.toUpperCase());
      const pathsByOperand = new Map(expected.flatMap(({ target, observation }) =>
        observation === undefined ? [] : [[targetKey(target.filePath), target.runtimePath]]));
      const parents = new Map<string, ReturnType<typeof observeWindowsTarget>>();
      const entries = new Map<string, string>();
      if (nativeFileWrite) {
        for (const { target } of expected) {
          const parent = dirname(target.filePath);
          let observation = parents.get(parent);
          if (observation === undefined) {
            observation = observeWindowsTarget(parent);
            parents.set(parent, observation);
          }
          entries.set(targetKey(target.filePath), join(observation.path, basename(target.filePath)));
        }
      }
      const createFileSeal = (mutated: ReadonlySet<string>): TargetSeal => ({
        pathFor: (path) => pathsByOperand.get(targetKey(path)),
        ...(checksSearchedFiles ? { assertOpenedRead: (path: string, opened: FileIdentity) => {
          const observation = expected.find(({ target }) => target.runtimePath === path)?.observation;
          if (observation?.ancestor !== path || observation.identity !== fileIdentityKey(opened)) throw new TargetIdentityChangedError();
        } } : {}),
        ...(nativeFileWrite ? { entryFor: (path: string) => entries.get(targetKey(path)) } : {}),
        verify: () => withLocalityDecision(() => {
          const current = expected.map(({ target, observation }) => resolveFileTarget(target.filePath, observation !== undefined));
          for (const [index, { target, observation }] of expected.entries()) {
            if (observation === undefined) continue;
            const actual = current[index]?.observation;
            if (actual === undefined) throw new TargetIdentityChangedError();
            if (mutated.has(targetKey(target.filePath)) || mutated.has(targetKey(target.runtimePath))) {
              if (actual.path !== observation.path) throw new TargetIdentityChangedError();
            } else assertWindowsTarget(observation, actual);
          }
          if (nativeFileWrite) {
            for (const [parent, observation] of parents) assertWindowsTarget(observation, observeWindowsTarget(parent), true);
            const roots = sanitizeAllowedDirectories(rawProjectRoots);
            if (JSON.stringify(roots) !== JSON.stringify(projectRoots) ||
                judgeProjectWrite(current.map(({ target }) => target), roots) !== insideProject) throw new TargetIdentityChangedError();
          }
        }),
        afterMutation: (path) => createFileSeal(new Set([...mutated, targetKey(path)])),
      });
      if (pathsByOperand.size > 0) fileTargetSeal = createFileSeal(new Set());
      return { sensitiveTarget, linkedTargets, projectRoots, insideProject };
    });
    let initialPathScope: ReturnType<typeof initialPathJudgment> | undefined;
    if (isWindows) {
      try { initialPathScope = initialPathJudgment(); }
      catch {
        return await denyUnresolvedFileTargets(pathEffect === "write" ? "Cannot resolve write target" : "Cannot resolve file target");
      }
    } else {
      unsealedRuleSubject = scopedRuleSubjectFor(tool, finalInput, executionCwd);
      if (canonicalFileTool !== undefined && pathEffect === "read" && targetFilePaths.length > 0 &&
          (checksSearchedFiles || registeredUnattendedStageOf(sessionId) !== undefined)) {
        try { fileTargetSeal = sealReadTargets(targetFilePaths); }
        catch { return await denyUnresolvedFileTargets("Cannot resolve file target"); }
      }
      for (const filePath of targetFilePaths) {
        let runtimePath: string;
        try {
          // Native edits must distinguish a new suffix from a dangling or
          // unreadable ancestor before sealing the one shared path snapshot.
          if (unsealedRuleSubject?.kind === "edit") {
            const resolved = resolveShellFilesystemPath(filePath, executionCwd);
            if (resolved.includes("\\")) throw new Error("Ambiguous write path");
            runtimePath = resolved;
          } else {
            runtimePath = fileTargetSeal?.pathFor?.(filePath) ?? resolvePathForPolicy(filePath);
          }
        } catch {
          return await denyUnresolvedFileTargets("Cannot resolve write target");
        }
        canonicalTargets.push({ filePath, canonicalPath: caseFoldForMatch(foldCanonicalPathSeparators(runtimePath)), runtimePath });
      }
    }
    const declaredPaths = (tool.pathFields ?? []).flatMap((field) => selectDeclaredPathValues(finalInput, field)).filter((path): path is string => typeof path === "string");
    const moves = canonicalFileMoves(tool, finalInput);
    const lexicalOf = (path: string): string => {
      const expanded = expandLeadingTilde(path);
      // A leading `.` names the working directory itself; spelling it as a dot component would make a share cwd ambiguous.
      const relative = expanded.replace(isWindows ? /^(?:\.(?:[\\/]+|$))+/u : /^(?:\.(?:\/+|$))+/u, "");
      return isAbsolute(expanded) ? expanded : relative === "" ? executionCwd : executionCwd + "/" + relative;
    };
    invocationPermissionContext.paths = canonicalTargets.flatMap((target) => {
      const operands = declaredPaths.filter((path) => resolveToolPathForPermission(path, executionCwd) === target.filePath);
      return (operands.length > 0 ? operands : [target.filePath]).map((path) => {
        const newName = moves.get(path);
        return { lexical: lexicalOf(path), canonical: target.canonicalPath, runtimePath: target.runtimePath,
          effect: canonicalFileTool !== undefined ? canonicalFilePathEffect(tool, finalInput, target.filePath, executionCwd) : requiredTier(invocationCategory),
          ...(newName === undefined ? {} : { newName: lexicalOf(newName) }) };
      });
    });
    // A guest's file has no host target. With nobody here to ask, an edit is judged by the guest path it spells.
    const guestFolder = brokeredFileRouteSelected && invocationPermissionContext.headless === true && canonicalFileTool !== undefined && invocationCategory === "write"
      ? brokeredFileCapability : undefined;
    let guestTargets: { path: string; effect: "read" | "write" }[] = [];
    if (guestFolder !== undefined) {
      const { resolveBrokeredWorkloadPath } = await import("../workload/runtime.js");
      try {
        guestTargets = declaredPaths.map((declared) => ({ path: resolveBrokeredWorkloadPath(guestFolder, declared),
          effect: canonicalFilePathEffect(tool, finalInput, resolveToolPathForPermission(declared, executionCwd), executionCwd) }));
      }
      catch { return await denyUnresolvedFileTargets("Cannot resolve write target"); }
      invocationPermissionContext.paths = guestTargets.map(({ path, effect }) => ({ lexical: path, canonical: path, runtimePath: path, effect }));
    }
    if (canonicalFileTool?.name === "delete_file") {
      const criticalTarget = canonicalTargets.map((target) => criticalDeleteTargetFor({ lexical: target.filePath, canonical: target.canonicalPath }, [executionCwd])).find((target) => target !== undefined);
      if (criticalTarget) invocationPermissionContext.floor = { code: "critical-delete", reason: "Deleting this root requires a fresh human approval.", target: criticalTarget };
    }

    const sensitiveTarget = initialPathScope !== undefined ? initialPathScope.sensitiveTarget : brokeredFileRouteSelected
      ? undefined
      : withLocalityDecision(() => PermissionManager.checkPathScope({
          canonicalTargets,
          allowedDirectories: invocationAllowedScope.directories,
          effect: pathEffect,
          blockReadsOutsideWorkingDirectories,
        }).sensitiveHit);
    const targetFilePath = canonicalTargets[0]?.filePath;
    // Targets a link sends somewhere other than their spelling; a card shows both.
    const linkedTargets = initialPathScope?.linkedTargets ?? (() => {
      const inProject = createProjectMembership(executionCwd);
      return canonicalTargets.flatMap((target) => {
        const { canonicalPath } = approvalTargetFor(target.filePath, target.runtimePath);
        return canonicalPath === undefined ? [] : [{ filePath: target.filePath, canonicalPath, outsideProject: !inProject(target.canonicalPath) }];
      });
    })();
    const sensitivePathPattern = sensitiveTarget?.pattern ?? null;

    // Turn-scope admission. `pluginTurnScopeTarget` answers "which plugin does
    // this invocation reach into" for BOTH plugin-owned surfaces the model can
    // pull in: a plugin's tools, and a plugin's SKILL body via
    // `skill_load("plugin:<id>:<localId>")` — the latter is a builtin tool, so
    // keying on `source === "plugin"` alone left it ungated while the prompt
    // catalog was already filtering the very same skills out of view.
    const pluginScopeTarget = pluginTurnScopeTarget(tool, finalInput);
    if (pluginScopeTarget && invocationPermissionContext.allowedPluginIds) {
      const targetPluginId = pluginScopeTarget.pluginId;
      const pluginAllowed = !!targetPluginId && invocationPermissionContext.allowedPluginIds.has(targetPluginId);
      if (!pluginAllowed) {
        const msg = t("be_executor.permBlockPluginOutOfScope", { name: toolUse.name, pluginId: targetPluginId ?? "(unknown)" });
        const durationMs = Date.now() - startTime;
        const blockedPermission: PermissionCheckResult = {
          decision: "deny", provenance: RULE_PROVENANCE,
          reason: `plugin ${pluginScopeTarget.surface} outside active allowed plugin scope`,
          };
        emitToolStart(callbacks, toolUse.name, finalInput, meta);
        callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
        await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, blockedPermission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
        return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
      }
    }

    if (sensitivePathPattern) {
      const msg = t("be_executor.sensitivePathBlock", { name: toolUse.name, source, filePath: sensitiveTarget?.filePath ?? "", pattern: sensitivePathPattern ?? "" })
        + buildPolicyDenialGuidance({
          rule: `sensitive-paths/${sensitivePathPattern}`,
          operand: sensitiveTarget?.filePath,
          retry: "never",
          // Layer 0: no directory grant reaches this path, so listing the
          // authorized ones would only suggest a retry that cannot work.
          alternative: "path-never-readable",
          allowedDirectories: invocationAllowedScope.directories,
        });
      const durationMs = Date.now() - startTime;
      const blockedPermission: PermissionCheckResult = {
        decision: "deny", provenance: RULE_PROVENANCE,
        reason: `sensitive path hard-block: ${sensitivePathPattern}`,
        denyReasons: [
          { reason: "sensitive-path", source: "sensitive-paths" },
        ],
      };
      emitToolStart(callbacks, toolUse.name, finalInput, meta);
      callbacks?.onToolEnd?.(toolUse.name, msg, true, meta, undefined, durationMs);
      await auditCurrentToolCall(sessionId, toolUse.name, source, trust, finalInput, msg, true, startTime, blockedPermission, Infinity, invocationPermissionContext, invocationCategory, executionCwd);
      return withHostShellExecutionPlan({ tool_use_id: toolUse.id, content: msg, is_error: true, hostRefused: true, durationMs });
    }

    let projectRoots: string[];
    let insideProject: boolean;
    if (initialPathScope !== undefined) {
      ({ projectRoots, insideProject } = initialPathScope);
    } else {
      // Project roots deliberately exclude the broader Layer 1 defaults and per-turn temp grants.
      const rawProjectRoots = [executionCwd, ...(permissionContext.projectDirectories ?? [])];
      projectRoots = sanitizeAllowedDirectories(rawProjectRoots);
      const lexicalProjectRoots = rawProjectRoots.map((root) => caseFoldForMatch(foldCanonicalPathSeparators(resolveToolPathForPermission(root, executionCwd))));
      insideProject = nativeFileWrite && areProjectWriteTargetsInside(canonicalTargets, lexicalProjectRoots, projectRoots,
        unsealedRuleSubject?.kind === "edit" ? unsealedRuleSubject.paths : undefined);
    }
    // Outside project roots, preserve the existing reviewer lane for supported host edits.
    const unsupportedTransfer = nativeFileWrite && insideProject && (tool.name === "extract_archive" || (tool.name === "copy_path"
      && !(typeof finalInput.sourcePath === "string" && await isFileCopyCheckpointSupported(finalInput.sourcePath, executionCwd))));
    const checkpointAvailable = !nativeFileWrite || unsupportedTransfer
      ? false
      // The recorder keys each mutation on the realpath-native identity
      // (canonicalPath∘resolve); feed the pre-check the same spelling so a win32
      // in-project write is not rejected by the matching form's lowercased drive
      // letter. The matching form stays on the membership test above.
      : insideProject ? await isCodeCheckpointAvailable(await Promise.all(canonicalTargets.map((target) => checkpointMutationIdentity(target.filePath)))) : undefined;
    const fileWritePolicy = isCanonicalFileTool(tool) && invocationCategory === "write" ? {
      insideProject: insideProject || guestFolder !== undefined && guestTargets.length > 0
        && guestTargets.every(({ path, effect }) => effect === "read" || path.startsWith(`${guestFolder.workload.cwd.replace(/\/$/u, "")}/`)),
      destinationInsideProject: !insideProject && nativeFileWrite && (tool.name === "copy_path" || tool.name === "extract_archive") && areProjectWriteTargetsInside(
        canonicalTargets.filter((target) => canonicalFilePathEffect(tool, finalInput, target.filePath, executionCwd) === "write"),
        [executionCwd, ...(permissionContext.projectDirectories ?? [])].map((root) => caseFoldForMatch(foldCanonicalPathSeparators(resolveToolPathForPermission(root, executionCwd)))),
        projectRoots, unsealedRuleSubject?.kind === "edit" ? unsealedRuleSubject.paths : undefined),
      checkpointAvailable, directoryApproved: false,
    } : undefined;

    readsIntoProject = fileWritePolicy?.destinationInsideProject === true && !blockReadsOutsideWorkingDirectories;

    // A saved Edit scope grants only the sealed file targets of this call.
    // It never becomes a session directory grant or widens a plugin's scope.
    const editSubject = unsealedRuleSubject?.kind === "edit" ? { ...unsealedRuleSubject, targets: canonicalTargets } : undefined;
    const manager = services.permissionManager;
    if (!brokeredFileRouteSelected && editSubject?.kind === "edit" && manager) {
      await manager.ensureProjectRulesLoaded(executionCwd);
      let savedEditAllowed: boolean;
      try {
        const initial = withLocalityDecision(() => {
          assertFileTargetsUnchanged();
          return manager.checkDetailed(toolUse.name, source, invocationCategory, overlayTriggerOrigin, {
            ...invocationPermissionContext, ruleSubject: editSubject, projectRulesCwd: executionCwd, fileWritePolicy,
            ...(registeredUnattendedStageOf(sessionId) !== undefined ? {
              sessionId, unattendedInvokedEffect: tool.unattendedEffect ?? "unknown", reportUnattendedDenials: false,
            } : {}),
          }, { signal: abortSignal });
        });
        const editDecision = "pending" in initial ? await initial.pending : initial;
        savedEditAllowed = withLocalityDecision(() => {
          if ("pending" in initial) assertFileTargetsUnchanged();
          return editDecision.decision === "allow" && manager.checkScopedRules(editSubject, executionCwd).decision === "allow";
        });
      } catch (error) {
        if (!isWindows && fileTargetSeal === undefined) throw error;
        return await denyFileTargets(changedTargetReason);
      }
      if (savedEditAllowed) {
        invocationAllowedScope = { directories: [...invocationAllowedScope.directories, ...canonicalTargets.map((target) => target.canonicalPath)] };
        invocationRuntimeAllowedDirectories = [...invocationRuntimeAllowedDirectories, ...canonicalTargets.map((target) => target.runtimePath)];
      }
    }

    // ── Step 2.6: Layer 1 — Allowed Directories ─────
    //
    // Skipped when no path-typed input was extracted (e.g. MCP network
    // calls). Shell tools run the same Layer 1 request path above because
    // their filesystem operands are parsed from the command string. Native
    // host tools and plugin tools both declare
    // path-bearing arguments on Tool.pathFields; plugin entries are copied
    // from host-validated manifest authority metadata by plugin-tool-adapter.
    if (canonicalTargets.length > 0 && !brokeredFileRouteSelected) {
      const checkCurrentFileScope = () => withLocalityDecision(() => {
        assertFileTargetsUnchanged();
        // A share or device spelling requires its own directory authority.
        const scopeTargets = canonicalTargets.map((target) => {
          const canonicalPath = directoryKey(target.filePath, target.canonicalPath);
          return canonicalPath === target.canonicalPath ? target : { ...target, canonicalPath, runtimePath: target.filePath };
        });
        const pathScope = PermissionManager.checkPathScope({
          canonicalTargets: scopeTargets,
          allowedDirectories: invocationAllowedScope.directories,
          effect: pathEffect,
          blockReadsOutsideWorkingDirectories,
          folderOnly: jobFolderOnly,
        });
        return { scopeTargets, pathScope };
      });
      let currentFileScope: ReturnType<typeof checkCurrentFileScope>;
      try { currentFileScope = checkCurrentFileScope(); }
      catch (error) {
        if (!isWindows && fileTargetSeal === undefined) throw error;
        return await denyFileTargets(changedTargetReason);
      }
      const { scopeTargets, pathScope } = currentFileScope;
      if (isWindows && pathScope.sensitiveHit) return await denyFileTargets(`sensitive path hard-block: ${pathScope.sensitiveHit.pattern}`);
      const outOfAllowed = pathScope.outOfAllowed;
      // `outsidePaths` is display data for the card alone: every path of this call that the one check above found outside.
      const outOfAllowedTarget = outOfAllowed === null ? null : { ...outOfAllowed, outsidePaths: pathScope.outsidePaths,
        realPath: scopeTargets.find((target) => target.filePath === outOfAllowed.filePath)?.runtimePath ?? outOfAllowed.canonicalPath };
      if (!outOfAllowedTarget) {
        // The person allowed this work in this folder, or to this file, for the conversation; the later checks alone would ask about it again.
        const answers = invocationPermissionContext.conversationAnswers;
        if (fileWritePolicy && answers && invocationPermissionContext.headless !== true && !sessionAuthorityWithheld(sessionId, ...answers.sessionIds())) {
          const granted = answers.folders().filter((grant) => grant.work === grantedWork).map((grant) => grant.directory);
          fileWritePolicy.directoryApproved = granted.length > 0 && withLocalityDecision(() => {
            const directories = sanitizeAllowedDirectories(granted);
            return scopeTargets.every((target) => isPathAllowed(target.canonicalPath, { directories }));
          });
          if (grantedWork === "edit" && approvalMemory?.kind === "key") {
            // An answer is kept under the origin the turn had when it was given; after a file read only a card that may be answered so is.
            const kept = answers.sessionIds().flatMap((answeredIn) => (["llm-tool-arg", "user-keyboard", "file-content"] as const).map((origin) => ({ answeredIn, origin })));
            for (const { answeredIn, origin } of kept) {
              const answer = await lookupUserDecision(tool.name, canonicalStringify(finalInput), source, origin,
                approvalCacheKeyIdentity(approvalCacheKey, approvalMemory), executionCwd, answeredIn).catch(() => null);
              if (answer?.decision === "deny") { fileWritePolicy.directoryApproved = false; break; }
              if (answer?.scope === "session") fileWritePolicy.directoryApproved = true;
            }
          }
        }
        // A read the directory list would have refused leaves no prompt and
        // no grant behind it, so the audit row is the only record that the
        // asymmetry — not a user authorization — is what admitted it.
        if (pathScope.readOutsideScope) {
          await services.auditWriter.auditPermissionGrant({
            toolName: toolUse.name,
            source,
            category: invocationCategory,
            directory: pathScope.readOutsideScope.filePath,
            policyRule: READ_ANYWHERE_AUDIT_RULE,
            permissionContext: invocationPermissionContext,
            provenance: RULE_PROVENANCE,
            audit: currentAuditMetadata(finalInput),
          });
        }
      } else {
        const dirLayerResult: PermissionCheckResult = {
          decision: "ask", provenance: RULE_PROVENANCE,
          reason: `out-of-allowed-dir: ${outOfAllowedTarget.filePath} (not in additionalDirectories)`,
          denyReasons: [
            {
              reason: "out-of-allowed-dir",
              source: "directory-policy",
            },
          ],
        };
        const resolution = await requestOutOfAllowedDirectoryAccess(
          outOfAllowedTarget,
          dirLayerResult,
          sensitivePathPattern,
          tool.pathFields ?? [],
          undefined,
          isWindows ? [...canonicalTargets, ...scopeTargets].map(target => target.runtimePath) : undefined,
        );
        if (!resolution.allowed) return resolution.result;
        if (!grantStillSealed(resolution.directorySeal)) return await denyFileTargets(changedTargetReason);
        if (resolution.permissionResult) {
          permissionResult = resolution.permissionResult;
          directoryAuthorization = { permission: resolution.permissionResult, humanApproved: resolution.humanApproved,
            ...(resolution.pendingRationale ? { pendingRationale: true, requestHumanApproval: resolution.requestHumanApproval } : {}) };
        }
        // A card that is forced keeps nothing but the answer for the conversation, where it offered one.
        const keepsGrant = !resolution.pendingRationale && invocationPermissionContext.manualRerun !== true
          && (resolution.permissionResult?.forceModal !== true || resolution.scope === "session");
        if (isWindows) {
           const prepare = () => prepareApprovedDirectories([resolution.approvedDirectory, ...[...canonicalTargets, ...scopeTargets].map(target => target.runtimePath)]);
           if (keepsGrant) {
             const denied = await propagateGrantScope(resolution.approvedDirectory, resolution.scope,
               resolution.permissionResult?.provenance ?? RULE_PROVENANCE, resolution.directorySeal, abortSignal, prepare);
             if (denied) return denied;
           } else {
             try { prepareWindowsDirectoryGrant(resolution.directorySeal, prepare)?.(); }
             catch { return await denyFileTargets(changedTargetReason); }
           }
         } else {
          if (keepsGrant) {
            const denied = await propagateGrantScope(resolution.approvedDirectory, resolution.scope, resolution.permissionResult?.provenance ?? RULE_PROVENANCE, resolution.directorySeal);
            if (denied) return denied;
            if (!grantStillSealed(resolution.directorySeal)) return await denyFileTargets(changedTargetReason);
          }
          applyApprovedDirectory(resolution.approvedDirectory);
          // The one card authorizes the complete sealed invocation; saved folders retain only the chosen scope.
          for (const target of [...canonicalTargets, ...scopeTargets]) applyApprovedDirectory(target.runtimePath);
         }
        if (fileWritePolicy && !resolution.pendingRationale && invocationPermissionContext.headless !== true) fileWritePolicy.directoryApproved = true;
      }
    }
    if (hostShellExecutionPermitBinding !== undefined) {
      hostShellExecutionPermitBinding = Object.freeze({
        ...hostShellExecutionPermitBinding,
        allowedDirectories: approvedShellDirectories ?? canonicalizeHostShellAllowedDirectories(invocationRuntimeAllowedDirectories),
      });
    }
    const evaluationContext = makeEvaluationContext({
      pathFields: tool.pathFields ?? [],
      targetFilePaths,
      sensitivePathsAdjacent: sensitivePathPattern ? [sensitivePathPattern] : [],
    });

    const taintedProjectRead = !brokeredFileRouteSelected && isTaintedProjectReadExempt({
      content: invocationPermissionContext.content, floorCode: invocationPermissionContext.floor?.code, toolName: tool.name, source, category: invocationCategory,
      targetsClear: () => {
        const rawProjectRoots = [executionCwd, ...(permissionContext.projectDirectories ?? [])];
        const lexicalProjectRoots = rawProjectRoots.map((root) => caseFoldForMatch(foldCanonicalPathSeparators(resolveToolPathForPermission(root, executionCwd))));
        return areProjectReadTargetsClear(canonicalTargets, lexicalProjectRoots, sanitizeAllowedDirectories(rawProjectRoots), declaredPaths);
      },
    });

    assertIssuedConversationShellRoute(hostShellExecutionPlan);
    const authorization = await authorizeToolInvocation({
      hostTerminalReapproval: hostTerminalReapproval !== undefined,
      ...(taintedProjectRead ? { taintedProjectRead: true as const } : {}),
      ...(checksSearchedFiles ? { checksSearchedFiles: true as const } : {}),
      pluginRuntimeInstance: generationLease?.generation.state.runtime.instance,
      directoryAuthorization,
      paths: invocationPermissionContext.paths,
      secretRead: invocationPermissionContext.secretRead,
      floor: invocationPermissionContext.floor,
      admissionDenial: invocationPermissionContext.admissionDenial
        ?? browserExactOriginAdmissionDenial(
          tool,
          finalInput,
          invocationPermissionContext.approvalMemory,
          sessionId,
          services.permissionManager?.browserSites,
        )
        ?? (() => {
          const reason = services.skillAdmissionCheck?.(sessionId, toolUse.name, finalInput);
          return reason ? { code: "mcp-skill-consent", reason } : undefined;
        })(),
      fileWritePolicy,
      services,
      tool,
      toolUse,
      source,
      trust,
      invocationCategory,
      approvalReasonPrefix,
      overlayTriggerOrigin,
      hostShellRequiresExplicitApproval,
      hostShellExecutionPlan: hostShellExecutionPlan ?? hostTerminalFloorPlan,
      hostShellExecutionPlanAudit,
      commandRoute,
      hostShellPathPolicyRelaxations: executionRoutePathPolicyRelaxations,
      hostShellExecutionPermitBinding,
      answerUses: answerUses(),
      processCwd,
      hostShellAnswer,
      verifiedShellCommand,
      ...(!brokeredHostShellRouteSelected() && !isWindowsContainerShell(hostShellExecutionPlan)
        && invocationPermissionContext.disposableSubstrate === undefined ? { preparedShellInvocation } : {}),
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
      ...((isWindows && canonicalTargets.length > 0 || fileTargetSeal !== undefined) ? { assertFileTargetsUnchanged } : {}),
      approvalCacheKey,
      executionCwd,
      auditCurrentToolCall,
      auditCancelledToolCall,
      ...(opts.onBrowserActionRefused ? { onBrowserActionRefused: opts.onBrowserActionRefused } : {}),
      terminalClaimed: () => services.invocationTerminal.state !== "open",
      auditCurrentPermissionAsk,
      withHostShellExecutionPlan,
      abortDeps,
      returnRationaleResumeBlock,
      sessionId,
      startTime,
      permissionResult,
      resolvedPluginOperation,
      pluginOperationPrincipal,
    });
    if ("tool_use_id" in authorization || authorization.outcome === "rationale-required") {
      return authorization;
    }
    if (fileTargetSeal !== undefined) {
      try { withLocalityDecision(() => assertFileTargetsUnchanged()); }
      catch (error) { return await denyFileTargets(t(fileTargetSealFailureKey(error))); }
    }
    if (hostTerminalReapproval && !authorization.humanApproved) {
      return await returnExecutionRouteFailure(new Error("Terminal reapproval requires an explicit human answer."));
    }
    permissionResult = authorization.permissionResult;
    const verifiedHostRead = permissionResult?.pipelineRequest?.shell?.verifiedHostRead === true;
    if (verifiedTraversalRequired && !verifiedHostRead) return await returnExecutionRouteFailure(new Error(verifiedTraversalRequired));
    if (requiresVerifiedHostReadDecision(verifiedShellCommand)) {
      if (!verifiedHostRead) verifiedShellCommand = undefined;
      else if (hostShellToolName === "bash") {
        if (!hostShellExecutionPlan || typeof finalInput.command !== "string") throw new Error("Verified read is missing its host launch plan");
        const requestedCwd = typeof finalInput.cwd === "string" ? finalInput.cwd : undefined;
        disposePreparedShellInvocation(preparedShellInvocation);
        try {
          preparedShellInvocation = prepareShellInvocation({ command: finalInput.command, requestedCwd, executionCwd,
            resolvedCwd: resolveHostShellWorkingDirectory(executionCwd, requestedCwd), toolUseId: toolUse.id,
            plan: hostShellExecutionPlan, verifiedShellCommand }, abortSignal);
          bindPreparedShellExecutableReadPaths(preparedShellInvocation);
        } catch (error) {
          return await returnExecutionRouteFailure(error);
        }
      }
    }
    hostShellAnswer = authorization.hostShellAnswer;
    hostShellAllowRuleDecision = authorization.hostShellAllowRuleDecision;
    const decidedPathPolicyRelaxations = executionRoutePathPolicyRelaxations ?? [];

    if (brokeredFileRouteSelected &&
        (canonicalFileTool !== undefined || canonicalBrokerLifecycleTool !== undefined)) {
      try {
        const capability = await acquireConfiguredBrokerCapability();
        if (capability === null) {
          throw new Error("workload broker is no longer available");
        }
        normalizedCanonicalFileInput = canonicalFileTool === undefined
          ? finalInput
          : normalizeCanonicalFileToolInput(canonicalFileTool, finalInput);
        const router = await import("../permissions/execution-router.js");
        executionRouteGrant = router.issueBrokeredToolExecutionGrant({
          capability,
          toolName: (canonicalFileTool ?? canonicalBrokerLifecycleTool)!.name,
          toolUseId: toolUse.id,
          normalizedInput: normalizedCanonicalFileInput,
          cwd: executionCwd,
        });
      } catch (error) {
        return await returnExecutionRouteFailure(error);
      }
    } else if (executionRoutePlan?.route === "disposable-container") {
      if (executionRoutePlan.disposableCapability?.kind === "workload-broker") {
        try {
          await updateExecutionRoute(executionRouteRequirementKind);
          if (executionRoutePlan?.route !== "disposable-container" ||
              executionRoutePlan.disposableCapability?.kind !== "workload-broker") {
            throw new Error("brokered workload capability is no longer available");
          }
          const router = await import("../permissions/execution-router.js");
          executionRouteGrant = router.issueExecutionGrant(executionRoutePlan, {
            toolUseId: toolUse.id,
            toolName: hostShellToolName!,
            decidedPathPolicyRelaxations,
          });
        } catch (error) {
          return await returnExecutionRouteFailure(error);
        }
      } else {
        finalizeExecutionRouteGrant = async () => {
          // Hooks, admission, and audit readiness may await arbitrary work.
          // Re-observe confinement after all of them, then mint the one-shot
          // grant at the final handler boundary without a local fallback.
          await updateExecutionRoute(executionRouteRequirementKind);
          if (executionRoutePlan?.route !== "disposable-container" ||
              executionRoutePlan.disposableCapability?.kind !== "operator-container") {
            throw new Error("disposable execution capability is no longer available");
          }
          const router = await import("../permissions/execution-router.js");
          executionRouteGrant = router.issueExecutionGrant(executionRoutePlan, {
            toolUseId: toolUse.id,
            toolName: hostShellToolName!,
            decidedPathPolicyRelaxations,
          });
          return executionRouteGrant;
        };
      }
    } else if (executionRoutePlan !== undefined && hostShellToolName !== undefined) {
      finalizeExecutionRouteGrant = async () => {
        await updateExecutionRoute(executionRouteRequirementKind);
        const router = await import("../permissions/execution-router.js");
        router.assertDecidedPathPolicyRelaxations(executionRoutePlan!, decidedPathPolicyRelaxations);
        return undefined;
      };
    }

    const terminalScope = approvalMemory.kind === "key" && approvalMemory.scope.kind === "terminal-command" ? approvalMemory.scope : undefined;
    const terminalBackend = hostTerminalRoute?.decidedBackend;
    const executeAuthorized = () => executeAuthorizedToolInvocation({
      originalToolUse,
      pluginRuntimeInstance: generationLease?.generation.state.runtime.instance,
      services,
      tool,
      toolUse,
      source,
      trust,
      invocationCategory,
      blockReadsOutsideWorkingDirectories,
      ...(invocationPermissionContext.shellAnalysisLimited ? { shellAnalysisLimitAdmitted: true as const } : {}),
      evaluationContext,
      approvalCacheKey,
      approvalPurpose,
      approvalReasonPrefix,
      overlayTriggerOrigin,
      targetFilePaths,
      sensitivePathPattern,
      invocationAllowedScope,
      hostShellExecutionPlanAudit,
      commandRoute,
      finalInput,
      sessionId,
      invocationPermissionContext,
      stepBasePermissionContext: permissionContext,
      rationaleResumeContext,
      returnRationaleResumeBlock,
      startTime,
      callbacks,
      meta,
      auditCurrentToolCall,
      auditCancelledToolCall,
      currentAuditMetadata,
      withHostShellExecutionPlan,
      permissionResult,
      humanApproved: authorization.humanApproved,
      scheduleFilesOn: authorization.scheduleFilesOn,
      approvedPolicyEpoch: authorization.approvedPolicyEpoch,
      permissionRecheckResult: authorization.permissionRecheckResult,
      checkCurrentPermission: authorization.checkCurrentPermission,
      authorizeGrepCandidate: authorization.authorizeGrepCandidate,
      replayRootBinding: opts.replayRootBinding,
      approvedInvocation: opts.approvedInvocation,
      refreshApprovedInvocation: opts.refreshApprovedInvocation,
      onBrowserActionActing: opts.onBrowserActionActing,
      browserCallerAbortSignal: opts.browserCallerAbortSignal,
      onBrowserActionRefused: opts.onBrowserActionRefused,
      fileTargetSeal,
      imageTargetPath: isWindows && tool.name === "view_image" ? canonicalTargets[0]?.runtimePath : undefined,
      abortSignal,
      hostShellExecutionPermitBinding,
      answerUses: answerUses(),
      processCwd,
      hostShellAnswer,
      hostShellAllowRuleDecision,
      hostShellExecutionPlan,
      hostShellRequiresExplicitApproval,
      executionRouteGrant,
      finalizeExecutionRouteGrant,
      hostTerminalRoute,
      checkCurrentHostTerminalPermission: authorization.checkCurrentHostTerminalPermission,
      hostTerminalRuleVersions: authorization.hostTerminalRuleVersions,
      onHostTerminalWriteRefused: onHostTerminalReapproval && terminalScope && terminalBackend !== undefined
        ? (releasedGeneration, policyEpoch) => {
          onHostTerminalReapproval({
            input: structuredClone(finalInput), scope: { ...terminalScope, controlGeneration: releasedGeneration },
            backend: terminalBackend, policyEpoch, executionCwd,
          });
        }
        : undefined,
      preparedShellInvocation,
      ...(preCardPowerShellParse !== undefined ? { preCardPowerShellParse } : {}),
      ...(runningPowerShellParse !== undefined ? { runningPowerShellParse } : {}),
      verifiedShellCommand,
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
      turnAbortSignal: callerAbortSignal,
      toolResultTokenCap,
      toolOutputCaptureFactory,
      executionCwd,
      parentEffectLedger,
      effectLedger,
      targetFilePath,
      linkedTargets,
      preResult,
      scriptPre,
      resolvedPluginOperation,
      pluginOperationPrincipal,
      pluginAuthLifecycle,
    });
    // The checkpoint snapshots the sealed project roots before the handler admission rechecks them.
    if (isWindows && permissionResult?.requiresCodeCheckpoint === true && !grantStillSealed(undefined)) return await denyFileTargets(changedTargetReason);
    const executedResult = permissionResult?.requiresCodeCheckpoint === true
      ? await withProjectWriteRoots(projectRoots, () => withRequiredCodeCheckpoint(executeAuthorized))
      : await executeAuthorized();
    const blockedSandbox = sandboxBlockForResult(executedResult);
    if (isShellExecutableRefusal(executedResult) && hostShellAllowRuleDecision !== undefined &&
      invocationPermissionContext.manualRerun !== true && !abortSignal?.aborted) {
      // Keep the command and route, but require a new one-shot decision after the lookup refusal.
      const retryServices = { ...services, invocationTerminal: services.invocationTerminal.nextAttempt() };
      const retryResult = await runToolInvocation(retryServices, {
        ...toolUse, id: rationaleBatchContext === undefined ? randomUUID() : toolUse.id, input: structuredClone(finalInput),
      }, rationaleBatchContext === undefined ? randomUUID() : groupId, displayOrder, {
        ...opts, executionCwd, permissionContext: { ...invocationPermissionContext, manualRerun: true },
      }, rationaleBatchContext);
      return "tool_use_id" in retryResult ? { ...retryResult, tool_use_id: toolUse.id } : retryResult;
    }
    if (blockedSandbox !== undefined && hostShellToolName !== undefined && hostShellExecutionPlan?.mode === "os-sandbox"
      && executedResult.is_error === true && blockedSandbox.command === finalInput.command && !abortSignal?.aborted
      && rationaleResumeContext === undefined && registeredUnattendedStageOf(sessionId) === undefined) {
      // A recorded filesystem refusal creates a new exact host request. Every permission stage runs again.
      // The retry is its own attempt with its own terminal row; this attempt already wrote one.
      const retryServices = { ...services, invocationTerminal: services.invocationTerminal.nextAttempt() };
      const retryResult = await runToolInvocation(retryServices, {
        ...toolUse, id: rationaleBatchContext === undefined ? randomUUID() : toolUse.id,
        input: { ...structuredClone(finalInput), cwd: blockedSandbox.cwd, executionMode: "host",
          justification: "The filesystem sandbox blocked this command. It may already have performed part of the operation; this approval retries the same command without filesystem isolation." },
      }, rationaleBatchContext === undefined ? randomUUID() : groupId, displayOrder, { ...opts, executionCwd, permissionContext: { ...invocationPermissionContext } }, rationaleBatchContext);
      return "tool_use_id" in retryResult ? { ...retryResult, tool_use_id: toolUse.id } : retryResult;
    }
    return executedResult;
    };
    try {
      return generationAccess && generationLease
        ? await generationAccess.runWithLease(generationLease, executeAdmitted)
        : await executeAdmitted();
    } finally {
      releasePowerShellReadPolicy?.();
      // Refused, denied and cancelled requests end here as well.
      runningPowerShellParse?.stop();
      conversationRouteSelection?.release();
      shellApprovalDirectory?.dispose();
      disposePreparedShellInvocation(preparedShellInvocation);
      generationLease?.release();
    }
  }
