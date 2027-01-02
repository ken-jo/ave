import { keepsIsolatedCommands, onlyFileReads, onlyReadContent, readInPersonsTurn, type TurnContent } from "../shared/turn-content.js";
import { projectRootEquals } from "../shared/project-identity.js";
import { isOwnNetworkHostname } from "../shared/typed-own-address.js";
import { beganUnseen, nobodyToAsk, startedOnCommandLine, type TurnStart } from "../shared/turn-start.js";
import { hostFolderHoldsNoRepository, hostPathIsAbsent } from "./new-repository.js";
import { recordPolicyExplanation } from "./decision-pipeline.js";
import { windowsQueryCore, type WindowsQueryCore } from "../main/windows-paths/query-core.js";
import type { WindowsNativeInvocation } from "./windows-native-invocation.js";
import { isStageReportFailureTool } from "../shared/workflow-template-types.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { BrowserSitePermissions } from "./browser-site-permissions.js";
import { BROWSER_TOOL } from "../shared/browser-tools.js";
import { inspectShellPermissionPaths } from "./rules/literal-shell-inspection.js";
import { isCurrentIssuedHostShellExecutionPlan } from "./host-shell-execution-plan-issuance.js";
import { isPowerShellStartupPinned } from "../shared/powershell-startup-policy.js";
import { analyzeShell } from "../shared/shell-analysis.js";
import { isReadOnlyCommand, searchesWithGit } from "./reviewer/host-risk-inspector.js";
import { shellQuote } from "../lib/shell-resolver.js";
import { wrapperCommand } from "./rules/shell-prefix-policy.js";
import { hasVerifiedHostRead, verifiedShellParsed } from "./verified-shell-command.js";
import { currentHostTerminalTurn } from "../tools/host-terminal-turn.js";
import { ownerAway, sessionAuthorityWithheld, turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import type { HostTerminalCommandScope } from "../tools/terminal-run.js";
import { isIssuedUserOwnedBrowserScope, type UserOwnedBrowserScope } from "./user-owned-browser-scope.js";
import type { ConversationShellRoute, ConversationShellRouteBlocker } from "../shared/conversation-shell-route.js";
import { ConversationShellRouteStore } from "./conversation-shell-route-store.js";
import { UserOwnedSurfaceStore } from "./user-owned-surface-store.js";
import type { UserOwnedSurface, UserOwnedSurfaceChoice } from "../shared/permissions-events.js";
import { UserOwnedSurfaceReviewError, type UserOwnedSurfaceReviewInput } from "./reviewer/user-owned-surface-reviewer.js";
import { runWithCeiling } from "../tools/executor-ceiling.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { isOwnComputerJob, isOwnersConnection, isRemoteConnection, isRemoteControllerAuthorityCurrent, isRemoteControllerBoundToSession, isRemoteUserOrigin, isUntaintedToolTrustOrigin } from "../shared/chat-origin.js";
import type { AnsweredProvenance, DecisionProvenance } from "./approval-gate.js";
import { HOST_PROVENANCE, RULE_PROVENANCE } from "./decision-provenance.js";
import { isCurrentShellRule, withCurrentShellRuleVersion, type ShellRuleVersion } from "../shared/shell-rule-version.js";


import { BuiltinLlmJudge, assertRiskClassificationTrace, traceRiskClassifier, type TracingRiskClassifier } from "./judge/builtin-llm-judge.js";
import { JudgeCircuitBreaker } from "./judge/judge-breaker.js";
import { isRunStageSession, requireRunGrantKey, runGrantKeyOfSession, runSessionOf } from "./run-grants.js";
import { JudgeContractError, JudgeFailure, isSameOrStricter, type JudgeLane, type JudgeRequest } from "./judge/judge-contract.js";
import { resolveJudge, type JudgeEngineDeps, type JudgeGate, type JudgeOutcome } from "./judge/judge-engine.js";
import { DEFAULT_JUDGE_SETTINGS, type JudgeBreakerSettings } from "./judge/judge-settings.js";
import { basename, dirname, normalize, resolve } from "node:path";
import { AGENTS_DOC_NAME, aveHome } from "../shared/ave-home.js";
import { exactCanonicalStringify } from "../shared/exact-json.js";
import { spendStandingAnswer, type StandingAnswer } from "./pending-answer-policy.js";
import { createHash } from "node:crypto";
import type { DenyRule, ToolCategory, ToolSource, ToolTrustOrigin } from "../tools/types.js";
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";
import type { ApprovalPersistenceGuard } from "./approval-persistence-guard.js";
import { answerEpochsOf, type AnswerEpochs } from "./pending-answer-policy.js";
import { permissionsFilePath as defaultPermissionsFilePath, permissionsFileModeMigrated, readPermissionsFile, updatePermissionsFile, type PermissionsFile } from "./permissions-store.js";
import { PermissionRulesFileCorruptError, storedRuleInvalidReason, validatePermissionRule } from "./rules/rule-files.js";
import { listStoredProjectRules, projectRulesLocation, type ProjectRuleRootBinding } from "./rules/project-rule-files.js";
import type { ScopedPermissionRule, ScopedPermissionRuleError, ShellRuleDialect } from "../shared/permissions-events.js";
import { ProjectRuleScopes, evaluatePowerShellSubject, evaluateShellSubject, shellDenyOnBoundedPrefix, type HostTerminalRuleTarget } from "./rules/rule-scopes.js";
import { isRuleSpecifier, matchesWebFetchHost, parseRuleSpecifier } from "./rules/rule-specifier.js";
import { isLiteralPwdOrEcho, resolveGitBashExecutable, RUNS_OTHER_CODE, sameShellExecutable, type GitBashExecutableProof, type ShellExecutableIdentity } from "./rules/git-bash-executable.js";
import { closedByName, closedForReading, closedForReadingReason, evaluateScopedRules, savedFileDenies, type SavedFileDenies, type ScopedRuleSubject, type ScopedRuleEvaluation } from "./rules/scoped-rule-matcher.js";
import { parseShellFloorCommand } from "./rules/shell-exfiltration.js";
import { inspectShellCommand } from "./rules/literal-shell-inspection.js";
import { ShellFloorContext, shellFloorInputExceeded, shellFloorParserBudgetExceeded } from "./rules/shell-floor-policy.js";
import { prepareShellFloorInput, type ShellFloorInput } from "./rules/shell-literal-data.js";
import { inspectPowerShellCommand, inspectPowerShellPermissionPaths, isLiteralPowerShellPwdOrEcho, searchesListedFiles, parsePowerShellCommand, POWERSHELL_PROVIDER_VARIABLE_REASON,
  powerShellProviderVariable, powerShellReadFromText, powerShellRuleShape, POWERSHELL_ALIAS_DEFINITION_REASON, POWERSHELL_DRIVE_MAPPING_REASON, POWERSHELL_DRIVE_REMOVAL_REASON, powerShellDriveMutation, powerShellOnlyReads, powerShellStartedCommands, onePlainTransfer } from "./rules/powershell-exfiltration.js";
import { isActiveBrokerGuestSubstrate, type DisposablePathPolicyRelaxation } from "./execution-router.js";
import { getActiveWorkloadBrokerProjection, isWorkloadBrokerActive } from "../workload/runtime.js";
import { analyzeShellForRules } from "./rules/shell-rule-matcher.js";
import { isPlainProjectPath, isPlainTouch, judgeTouches, liesIn, namesProtected, type TouchFindings } from "./touches.js";
import { readsSecretOfHistory } from "./rules/git-history-secrets.js";
import { discardsFiles, fileAmong, hasTransfer, isLocalGit, isPlainTransfer, isProgramFile, namesKeptFile, onlyRunsAndTransfers, planAnswers, planBashWork, planWorkCommand, plansConnection, readCommandLineText, readsOnlyNamedFiles, searchesUnnamedText, startedCommands, workStaysInProject } from "./rules/project-work.js";
import { isDestructiveShellArgv, noReusableRuleReason, MAX_LITERAL_COMMAND_LENGTH } from "./rules/shell-prefix-values.js";
import { isStagedTurnSource } from "../shared/staged-origins.js";
import { PERMISSION_REVIEWER_FRAMEWORK_VERSION } from "../shared/permission-reviewer-framework.js";
import type { ApprovalMemory, UserApprovalHitPayload, UserApprovalVerdict } from "../shared/permissions-events.js";
import { decidePermission, isProjectFileEdit, policyDecision, policyEvidence, EXACT_HOST_RULE_REASON_CODE, GIT_BASH_HOST_RULE_REASON_CODE, HEADLESS_HOST_RULE_REASON_CODE, IN_PROJECT_READ_ONLY_REASON_CODE, NO_APPROVER_MESSAGE, SANDBOX_UNAVAILABLE_REASON, SHELL_ANALYSIS_LIMIT_REASON, SHELL_UNRESOLVED_OPERAND_REASON, SHELL_CONVERSATION_REASON_CODE, VERIFIED_HOST_READ_REASON_CODE, type PermissionDecisionRequest, type PermissionPipelineDecision } from "./decision-pipeline.js";
import { isNativeShellRequest } from "./headless-decisions.js";
import { isolationClosesSecretFiles } from "../shared/container-platform.js";
import { registeredUnattendedStageOf, reportUnattendedDenial, unattendedStageOf, unattendedStageChangesFiles } from "./unattended-lane-registry.js";
import { unattendedGenerationTool } from "./unattended-lane.js";
import type { ToolEffectEvidence, ToolEffectResolver } from "./tool-effect-evidence.js";
import { exactShellRuleFor } from "./rules/shell-rule-approval.js";
import { isHostNetworkSubject, isServerRedirectSubject } from "./host-network-subject.js";
import { canonicalEgressHost, isValidEgressPort } from "./egress-grants.js";
import {
  UnavailableRiskClassifier,
  RuleBasedRiskClassifier,
  maxVerdict,
  isDestructiveShellText,
  type LlmRiskClassificationTrace,
  screenEgressRequest,
  screenBrowserEvalInput,
  type RiskClassifier,
  type RiskVerdict,
  type ToolInvocationContext,
} from "./reviewer/risk-classifier.js";
import {
  getShellContainmentEpoch,
  resolveReviewerSandboxCacheState,
  type DisposableSubstrate,
  type ReviewerSandboxCacheState,
} from "./sandbox-capability.js";
import {
  getHostShellExecutionPlanAuditProjection,
  isConfinedHostShellExecution,
  isOrdinaryHostShellPlan,
  requiresUnsandboxedShellAsk,
  exactRulePassesUnsandboxedShellAsk,
  blockedShellPlanDenial,
  type HostShellExecutionPlan,
} from "./host-shell-execution-plan.js";
import { isGitBashHostPlan, isVerifiedGitBashReadPlan } from "../shared/unsandboxed-shell-ask.js";
import type { PermissionEvaluationContext } from "./evaluation-context.js";
import type { VerdictCache } from "./reviewer/verdict-cache.js";
import type { RecentlyDeniedStore } from "./reviewer/recently-denied.js";
import { globMatch } from "../lib/glob-matcher.js";
import {
  approvalCacheKeyIdentity,
  approvalConversationRoot,
  isExactArgsDecision,
  lookupApproval,
  canonicalStringify,
  captureApprovalWorkingDirectory,
  getUserApprovalGeneration,
} from "./user-approval-store.js";
import { maskSensitiveData } from "../audit/dlp-filter.js";
import { isSensitivePath,
  isAdmissionDeniedPath,
  createPermissionPathEvidence,
  createProjectMembership,
  type PermissionPathEvidence,
  canonicalizePathForMatch,
  caseFoldForMatch,
  keepSecretNames,
  protectedControlEntryFor,
  openHookFolderRead,
} from "./sensitive-paths.js";
import { validateSandboxPath } from "../sandbox/path-validator.js";
import { boundStageWorkspace, isOwnStageWorkspacePath, isStageWorkspacesPath } from "./stage-workspace-binding.js";
import { resolveShellFilesystemPath } from "../shared/shell-filesystem-path.js";
import { resolveToolPathForPermission } from "../shared/tool-path-resolution.js";
import { openWritesOf } from "../tools/shell-path-policy.js";
import { PIPED_GIT_PUSH_REASON, PIPED_POWERSHELL_GIT_PUSH, pipesGitPush, readUnattendedGitLine, readUnattendedPowerShellGitLine } from "../tools/unattended-git-line.js";
import { isPathAllowed, isPathAllowedForEffect, sanitizeAllowedDirectories, type PathEffect } from "./allowed-directories.js";
import { errorMessage } from "../shared/error-message.js";
import type { ExecutionMode } from "../shared/permission-mode.js";
import type { ApprovalSurface } from "../shared/authorization-required.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { isLexicallyWithinSandbox } from "../sandbox/path-validator.js";
import { admitLocalRoute, isLocalityFailure, localFs, rethrowLocalityFailure, withLocalityDecision } from "../shared/local-path-io.js";
import { t } from "../i18n/index.js";
import { windowsDenyUnenforceableAtBoot, windowsObligationsApply } from "./admitted-obligation.js";
import { createSerialQueue } from "../lib/with-file-lock.js";
import { capturePersistedPolicyVersion, isPersistedPolicyVersionCurrent, stalePermissionPolicy, persistedPolicyVersionForContent, STALE_PERMISSION_POLICY, type PersistedPolicyVersion } from "./persisted-policy-version.js";
import {
  batchWindowsShellWorkingDirectories,
  captureShellWorkingDirectoryIdentity,
  matchesShellWorkingDirectoryIdentity,
  sameShellWorkingDirectoryIdentity,
  type ShellWorkingDirectoryIdentity,
} from "./shell-working-directory-identity.js";

export type PermissionDecision = "allow" | "deny" | "ask";

// Which host shell's language a shell rule subject is written in.


// graduated grant tier. A persisted "Allow always" grant carries a tier so a grant made on a read tool ("read") does NOT silently authorize a later write/shell/network/meta invocation of the same pattern, while a grant made on a write/shell/network/meta tool ("write") covers everything. This makes a grant category-aware instead of the previous flat, all-or-nothing behaviour. The ranking is monotone (read < write): a grant is only ever upgraded, never downgraded, and the covered set widens with the tier.
export type GrantTier = "read" | "write";

// item-4 — a single path-scoped "Allow always" grant pruned by PermissionManager.prunePathGrantsUnderRoot. Returned so the caller (workspace.removeRoot) can write a redacted per-pattern audit tuple instead of only a count. `path` is the RAW extracted grant path (unredacted) — the caller is responsible for `redactFsPath`-ing it before it reaches the audit log; it never crosses the IPC boundary to the renderer.
export interface PrunedGrant {
  // The full persisted rule pattern, e.g. `write_file:path:/abs/target`.
  pattern: string;
  // Tool-name prefix of the grant (`write_file`), or the whole pattern if the marker split is unexpectedly absent (defensive — should not happen).
  toolName: string;
  // Graduated grant tier at prune time (legacy/absent → grandfathered write).
  tier: GrantTier;
  // Raw absolute path the grant targeted (UNREDACTED — caller must redact).
  path: string;
}

export interface PermissionRule extends ShellRuleVersion {
  // Either a legacy glob over the tool name / approval cache key (`web_fetch`, `write_file:path:/abs`) or a rules-language specifier (`Bash(git status *)`, see `rules/rule-specifier.ts`). Classified by shape.
  pattern: string;

  // Precedence is deny > ask > allow regardless of order or specificity.
  action: "allow" | "deny" | "ask";

  source?: ToolSource;
  gitBashExecutable?: ShellExecutableIdentity;
  // Untiered allow grants retain legacy write authority; deny rules ignore tiers.
  tier?: GrantTier;
}

// Reviewer routes retain their foreground or headless audit identity. Automatic review permits LOW/MEDIUM; HIGH asks in foreground and denies when no approval surface is available.
export type ReviewerLane = "foreground-auto" | "headless";

export type ReviewerDispatchOutcome =
  | "fresh"
  | "cache"
  | "approval-memory"
  // Rule verdict is final by construction; the LLM was never consulted.
  | "host-determined"
  | "unavailable"
  | "error"
  | "timeout"
  | "malformed"
  | "sandbox-state-changed";

export type ReviewerAutoDecisionOutcome = Extract<
  ReviewerDispatchOutcome,
  "fresh" | "cache" | "approval-memory" | "host-determined"
>;

// Exhaustive fail-closed SOT for reviewer outcomes that may auto-decide.
export function isReviewerAutoDecisionOutcome(
  outcome: ReviewerDispatchOutcome | undefined,
): outcome is ReviewerAutoDecisionOutcome {
  if (outcome === undefined) return false;
  switch (outcome) {
    case "fresh":
    case "cache":
    case "approval-memory":
    // Host-determined is the STRONGEST auto-decision basis, not the weakest: the verdict came from a deterministic rule the host owns, so there is no model judgement to second-guess before acting on it.
    case "host-determined":
      return true;
    case "unavailable":
    case "error":
    case "timeout":
    case "malformed":
    case "sandbox-state-changed":
      return false;
    default: {
      const exhaustive: never = outcome;
      void exhaustive;
      return false;
    }
  }
}

export interface PermissionCheckResult {
  reasonCode?: string;
  pipelineRequest?: PermissionDecisionRequest;
  requiresCodeCheckpoint?: true;
  decision: PermissionDecision;
  reason: string;
  // Layer 5 reviewer routing marker. Only PermissionManager may set this. Executor must not infer reviewer eligibility from `decision: "ask"` because overlay-trigger, strict, and low-trust MCP asks are hard user-approval gates.
  reviewer?: {
    route: ReviewerLane;
    requestId?: string;
    verdict?: RiskVerdict;
    outcome?: ReviewerDispatchOutcome;
    // Host-issued deterministic evidence for this exact invocation.
    approvalBasis?: ReviewerApprovalBasis;
  };
  // Per-invocation hard-ask marker. When `true`, this `ask` decision MUST be confirmed by the user on every invocation and is NEVER auto-skipped by the explicit-approval memory store (Store B). Policy sets it only after choosing a hard user-approval lane; `decisionOverride: "ask"` may instead use the common foreground reviewer route when that route is eligible.
  forceModal?: boolean;
  // Structured reasons describe the current deny entry; later pipeline stages do not run.
  denyReasons?: ReadonlyArray<{
    reason: string;
    source: string;
  }>;
  // Who made this decision; audit rows record it. A step that changes the decision sets it again.
  provenance: DecisionProvenance;
  // The answered allow a host refusal overrode; the deny row keeps its answerer beside the host's own origin.
  answer?: AnsweredProvenance;
}

export interface PermissionCheckContext {
  windowsNativeInvocation?: WindowsNativeInvocation;
  agentBrowser?: true;
  rationaleAvailable?: boolean;
  userOwnedBrowser?: UserOwnedBrowserScope;
  hostTerminalTurn?: HostTerminalCommandScope;
  trustOrigin?: ToolTrustOrigin;
  approvalSurface?: ApprovalSurface;
  mcpReadOnlyHint?: boolean;
  /** A page of an installed extension calls that extension's own tool, which is not declared irreversible. */
  ownExtensionPage?: true;
  manualRerun?: boolean;
  secretRead?: boolean;
  floor?: PermissionDecisionRequest["floor"];
  // Rule "Tainted project read" (permission-decision-tree.md): a built-in read whose targets the host proved inside approved
  // project roots, in a turn whose only extra principal is file content. Its other-principal floor lifts when no target is
  // a secret, protected, escaping or refused path.
  taintedProjectRead?: true;
  /** Whose words are in the turn and what came in. Absent for a call outside a turn. */
  content?: TurnContent;
  /** What the turn read does not close an address of this computer that the user wrote; absent where another agent or an app speaks. */
  typedAddressesHold?: true;
  /** The call opens an address of this computer or the home network that the user wrote, so nobody has to see the chat for it. */
  ownAddress?: true;
  /** Whether the user wrote this address, for a command that only gets what it holds. */
  isOwnAddress?: (url: string) => boolean;
  /** Folders allowed for the conversation, each with the work it was allowed for; present where the person's conversation answers hold. */
  conversationAnswers?: { sessionIds(): readonly string[]; folders(): readonly { readonly directory: string; readonly work: string }[] };
  exfiltration?: PermissionDecisionRequest["exfiltration"];
  admissionDenial?: PermissionDecisionRequest["admissionDenial"];
  paths?: PermissionDecisionRequest["paths"];
  /** The call reaches outside the directories of its conversation. */
  outsideDirectory?: true;
  /** Set by the check, never by a caller: see the request field of the same name. */
  conversationOffered?: true;
  shellReadOnlyProven?: boolean;
  shellAnalysisLimited?: true;
  /** The limit is an operand only known at run time, not an exhausted analysis. */
  shellUnresolvedOperand?: true;
  shellEscalated?: boolean;
  // Host-derived native file facts; never accepted from tool arguments.
  fileWritePolicy?: { insideProject: boolean; /** The destination of a copy or an unpacked archive whose source lies elsewhere. */ destinationInsideProject?: boolean; checkpointAvailable?: boolean; directoryApproved: boolean; projectApprovalGeneration?: string };
  disposableSubstrate?: DisposableSubstrate;
  // Effective guest cwd sealed by the executor; usable only with a live confirmed broker route.
  guestCwd?: string;
  /** What the guest itself showed about the folders in which the command creates a repository. */
  guestHoldsNoRepository?: (folder: string, bare: boolean) => boolean;
  /** Whether the guest showed that nothing lies at a path the command checks out. */
  guestPathIsAbsent?: (path: string) => boolean;
  /** The folder of the person's own hooks, where the host itself starts a reviewed hook from there; never from a tool call. */
  hookStartFolder?: string;
  /** The data folder of the extension whose approved hook the host itself starts; never from a tool call. */
  hookDataFolder?: string;
  /** Filled by the check: the control folders of new repositories that this one isolated command may create. */
  newRepositories?: { controls: readonly string[] };
  /** Filled by the check: how Ave runs this one line of everyday git work that nobody watches, its remote parts outside the isolation. */
  unattendedGit?: Partial<import("../tools/unattended-git-line.js").UnattendedGitWork>;
  // Host-only bound native execution; JSON and terminal callers cannot issue it.
  verifiedShellCommand?: import("./verified-shell-command.js").VerifiedShellCommand;
  // Host-issued per-invocation substrate, sealed before permission evaluation.
  hostShellExecutionPlan?: HostShellExecutionPlan;
  // Host cwd observed before permission evaluation. Null means the observation failed.
  hostShellCwdIdentity?: ShellWorkingDirectoryIdentity | null;
  // No human approval surface is available; the pipeline denies any human fallback.
  headless?: boolean;
  /** Set while a command is judged as project work without the other-principal floor: content from outside came in and the turn read a file. */
  floorSetAside?: true;
  /** Why a schedule may not run this program, kept for the refusal once the floor of outside content is back. */
  buildRefused?: NonNullable<PermissionDecisionRequest["shell"]>["buildRefused"];
  /** Who started the turn and who can answer in it. Absent for a call outside a turn. */
  start?: TurnStart;
  // Permission policy — full approval-cache identity for authority-sensitive tools. When present, user allow rules / allow-always entries match this key instead of the bare tool name so a benign prior approval cannot silently authorize a later call with a broader argument scope.
  approvalCacheKey?: string;
  approvalMemory?: ApprovalMemory;
  // Host-owned authenticated controller provenance, bound to this session.
  remoteControllerAuthority?: RemoteControllerAuthority;
  // Tool-author `decisionOverride` for `meta`-category builtin tools, carried from the executor so the post-computation guard owns re-elevation (V1 SOT). A foreground `"ask"` meta invocation uses the same reviewer route as write/shell/network in automatic execution mode; otherwise it remains a per-invocation `forceModal` ask. `"always-allow-with-audit"` is short-circuited before checkDetailed runs. Non-meta callers pass `undefined`.
  decisionOverride?: "ask" | "always-allow-with-audit";
  // Host-built rule subject. Native file subjects retain the sealed path snapshot; mediated fetches and MCP use actual destination/tool identity. Shell dialects share floors; Bash rules match only the bash dialect.
  // `hostTerminal`: a command typed into the user's own host terminal, with the dialect sealed by its actual shell.
  ruleSubject?: { kind: "shell"; dialect: ShellRuleDialect; command: string; cwd?: string; hostTerminal?: HostTerminalRuleTarget } | ScopedRuleSubject;
  // project whose per-project rule file applies. The caller must have awaited PermissionManager.ensureProjectRulesLoaded for it.
  projectRulesCwd?: string;
  // The approved project roots of this invocation: a literal pwd or echo whose cwd is inside one runs without a card.
  approvedRoots?: readonly string[];
  // Host-only per-invocation route; a missing shell route is plain (no sandbox). pathPolicyRelaxations comes from the selected execution plan (executionPlanPathPolicyRelaxations); missing means none.
  disposableShellRoute?: boolean;
  nativeToolLaunch?: true;
  // Configured roots supplied by the host, without temporary invocation directory grants.
  projectDirectories?: readonly string[];
  shellExecution?: { runsSandboxed: boolean; pathPolicyRelaxations?: readonly DisposablePathPolicyRelaxation[]; environmentSnapshot?: Readonly<Record<string, string | undefined>>; allowedDirectories?: readonly string[] };
  // Conversation the invocation belongs to: selects its "This session" shell rules (`addSessionRule`).
  sessionId?: string;
  // Host-detected approval-store corruption is an admission failure, naming the file.
  permissionStoreError?: string;
  unattendedInvokedEffect?: ToolEffectEvidence;
  unattendedCallInput?: unknown;
  invocationSubject?: unknown;
  invocationCwd?: string;
  // Preliminary checks can evaluate lane policy without publishing a denial.
  reportUnattendedDenials?: false;
  unattendedNetwork?: PermissionDecisionRequest["unattendedNetwork"];
  unattendedNetworkRule?: NetworkRuleDecision;
}

type HostTerminalPermissionContext = Pick<PermissionCheckContext, "agentBrowser" | "hostTerminalTurn" | "userOwnedBrowser" | "trustOrigin" | "sessionId" | "remoteControllerAuthority" | "headless" | "approvalSurface">;
export type InitialPermission = PermissionCheckResult | { pending: Promise<PermissionCheckResult> };
type PreparedPermission = {
  pipelineRequest: PermissionDecisionRequest;
  hostTerminalContext?: HostTerminalPermissionContext;
  reportDenial?: boolean;
  onIssue?: (result: PermissionCheckResult) => void;
};
// The adapter survives a restart. Its prior decisions do not.
function currentNativePolicy({ owner, epoch }: Pick<NativePolicy, "owner" | "epoch">): boolean {
  return owner === windowsQueryCore() && owner.ownsProfile && owner.profileEpoch === epoch;
}

type NativePolicy = {
  owner: WindowsQueryCore;
  epoch: number;
  facts: string;
  code: string;
  remembered: string;
  manual: string;
  effect: string;
  attended: string;
};
type IssuedPipelineRequest = {
  request: PermissionDecisionRequest;
  policyEpoch: string;
  policyContextEpoch: string;
  chatRuntimeGeneration?: number;
  hostTerminalContext?: HostTerminalPermissionContext;
  pendingReview?: true;
  native?: NativePolicy;
};

// Permission policy input bundle for reviewer-agent dispatch. Set when the caller wants the headless lane to consult the Layer 5 classifier (rather than the temporary "reviewer → ask" mapping).
export interface ReviewerDispatchInput {
  rationaleAvailable?: boolean;
  // Original host policy result; dispatch must preserve its per-call authority and reason.
  permissionDecision?: Pick<PermissionCheckResult, "decision" | "reason" | "reviewer" | "pipelineRequest">;
  // Host invocation identity shared by scope assessment and ordinary review.
  invocationId: string;
  // Conversation whose turn is being reviewed.
  sessionId?: string;
  source: ToolSource;
  category: ToolCategory;
  // Manifest-declared path-bearing argument selectors. Dotted selectors are supported.
  pathFields: readonly string[];
  // Finalized executable input. Redact at display and persistence sinks, never before classification.
  finalInput: Record<string, unknown>;
  // The cwd the tool will execute against. Threaded into ToolInvocationContext.executionCwd so the reviewer resolves path arguments with the enforcer's resolver (resolveToolPathForPermission) instead of `process.cwd`. Required so a producer cannot silently reintroduce the divergence.
  executionCwd: string;
  // Metadata-only projection for audit sinks; never an authority input.
  auditInput?: Record<string, unknown>;
  // Invocation identity for local approval/cache matching, when it must differ from finalInput. It no longer normally does — the pipeline lanes pass one raw object — so this defaults to `finalInput`. Retained for callers that genuinely key approval identity on a narrowed projection.
  cacheIdentityInput?: Record<string, unknown>;
  // Captured policy/sandbox context for user review.
  evaluationContext?: PermissionEvaluationContext;
  // Recent user-authored message used for reviewer context-quality checks.
  conversationContext?: {
    recentUserMessage?: string;
    currentTaskStep?: string;
  };
  allowedDirectories: string[];
  sensitivePathsAdjacent: string[];
  // Cache identity must include the caller's trust origin. A high-trust verdict cached for `user-keyboard` is unsafe to serve to an `llm-tool-arg` invocation of the same shape — the underlying intent differs even when arguments match. Required so the verdict-cache lookupKey hash always includes origin.
  trustOrigin: ToolTrustOrigin;
  // Tool-declared authority cache identity, when present.
  approvalCacheKey?: string;
  // What a remembered decision is keyed on; host-derived with approvalCacheKey.
  approvalMemory?: ApprovalMemory;
  // When true, out-of-allowed-dir access also routes to the reviewer.
  outOfAllowedDir?: boolean;
  // Sandbox-write LOW requires a host-computed owning root and verified path containment; manifest self-attestation carries no authority.
  ownerPluginSandboxRoot?: string;
  // Originating external MCP stdio server id (from `Tool.mcpServerId`). Threaded so the reviewer reports the GENUINE os-sandbox capability for a server whose worker was actually sandbox-wrapped (and so the verdict cache scopes by the real substrate). Omitted for non-MCP calls.
  mcpServerId?: string;
  // worker-confinement — originating plugin worker identity (from Tool pluginId/workerId). Both fields are required for plugin calls to report a genuine sandbox capability; omitted values keep the historical unwrapped plugin substrate (`none`).
  pluginId?: string;
  workerId?: string;
  // Executor-sealed substrate for canonical builtin shell invocations only.
  hostShellExecutionPlan?: HostShellExecutionPlan;
  // Executor-selected disposable guest for this invocation (shell or canonical file route).
  disposableSubstrate?: DisposableSubstrate;
}

// Host-only assessment evidence; structural lookalikes cannot grant persistence.
export interface ReviewerApprovalBasis {
  readonly ruleVerdict: RiskVerdict["level"];
  readonly outcome: ReviewerDispatchOutcome;
  readonly workingDirectory: Readonly<{ path: string; identity: string }>;
  readonly requestIdentity: string;
}
const issuedApprovalBases = new WeakSet<ReviewerApprovalBasis>();
export function matchesReviewerApprovalBasis(
  basis: ReviewerApprovalBasis | undefined,
  request: { reviewerOutcome?: ReviewerDispatchOutcome; toolName: string; args: unknown; source?: string; toolCategory?: string; trustOrigin?: string; approvalCacheKey?: string; evaluationContext?: PermissionEvaluationContext },
): basis is ReviewerApprovalBasis {
  return basis !== undefined && issuedApprovalBases.has(basis) && basis.outcome === request.reviewerOutcome &&
    basis.requestIdentity === canonicalStringify({
      toolName: request.toolName, args: request.args, source: request.source,
      category: request.toolCategory, trustOrigin: request.trustOrigin,
      approvalCacheKey: request.approvalCacheKey,
      executionCwd: request.evaluationContext?.executionCwd,
    });
}

// Evidence returned by review, consumed by the central permission pipeline.
export interface ReviewerDispatchResult {
  requestId?: string;
  verdict: RiskVerdict;
  outcome: ReviewerDispatchOutcome;
  approvalBasis?: ReviewerApprovalBasis;
  // "hit" / "miss-stale" / "miss-expired" / "miss-not-found" — surfaces the audit-trail "from cache" hint (design v2.1 selective invalidation).
  cacheReason: "hit" | "miss-stale" | "miss-expired" | "miss-not-found";
  judge: JudgeOutcome;
}

type ReviewerAssessmentResult = Omit<ReviewerDispatchResult, "judge">;
const CONTAINED_REPOSITORY_CREATION_REASON = "The isolated shell cannot create a git repository (git init or git clone). Resend with executionMode: \"host\" and a justification.";
const CONTAINED_REPOSITORY_SETTINGS_REASON = "The isolated shell cannot change a git repository's settings (git config, git push -u, renaming or tracking a branch), because it keeps them read-only. Resend with executionMode: \"host\" and a justification.";
const CONTAINED_CLONE_INTO_FOLDER_REASON = "The isolated shell cannot clone into the working folder itself, because it holds protected names there and the folder is never empty. Clone into a new subfolder, or resend with executionMode: \"host\" and a justification.";
const REVIEWER_RECONFIGURATION_ERROR = "Permission reviewer reconfiguration did not complete; automatic review is unavailable.";

interface JudgeDispatchResult {
  outcome: JudgeOutcome;
  reviewer?: ReviewerAssessmentResult;
  baseline?: ReviewerDispatchResult;
  ruleVerdict: RiskVerdict;
}

function reviewerResultForJudge(judged: JudgeDispatchResult): ReviewerDispatchResult {
  return {
    verdict: judged.reviewer?.verdict ?? judged.ruleVerdict,
    outcome: judged.reviewer && !isReviewerAutoDecisionOutcome(judged.reviewer.outcome) ? judged.reviewer.outcome : judged.outcome.judged && judged.outcome.fallback
      ? judged.outcome.fallback === "timeout" ? "timeout" : judged.outcome.fallback === "unparseable" ? "malformed" : judged.outcome.fallback === "unavailable" ? "unavailable" : "error"
      : judged.reviewer?.outcome ?? "host-determined",
    cacheReason: judged.reviewer?.cacheReason ?? "miss-not-found",
    ...(judged.reviewer?.approvalBasis ? { approvalBasis: judged.reviewer.approvalBasis } : {}),
    judge: judged.outcome,
  };
}


function reviewerAssessmentTrace(
  result: Pick<ReviewerDispatchResult, "verdict" | "outcome">,
  ruleVerdict: RiskVerdict,
): LlmRiskClassificationTrace {
  if (!isReviewerAutoDecisionOutcome(result.outcome)) {
    const kind = result.outcome === "timeout" ? "timeout" : result.outcome === "malformed" ? "unparseable" : result.outcome === "unavailable" ? "unavailable" : "error";
    throw new JudgeFailure(kind, result.verdict.reason);
  }
  return {
    ruleVerdict, finalVerdict: result.verdict, llmVerdict: null,
    outcome: result.outcome === "host-determined" ? "host-determined" : "fresh",
  };
}

// RejectResponse interface and MAX_REVIEWER_RETRIES deferred to follow-up.

function sameReviewerSandboxCacheState(
  a: ReviewerSandboxCacheState,
  b: ReviewerSandboxCacheState,
): boolean {
  const ac = a.capability;
  const bc = b.capability;
  return (
    a.source === b.source &&
    a.substrate === b.substrate &&
    a.wrapped === b.wrapped &&
    a.mcpServerId === b.mcpServerId &&
    a.pluginId === b.pluginId &&
    a.workerId === b.workerId &&
    ac.kind === bc.kind &&
    ac.confidence === bc.confidence &&
    ac.reason === bc.reason &&
    ac.platform === bc.platform &&
    ac.confines?.filesystem === bc.confines?.filesystem &&
    ac.confines?.process === bc.confines?.process &&
    ac.confines?.network === bc.confines?.network &&
    canonicalStringify(a.hostShellExecutionPlan ?? null) ===
      canonicalStringify(b.hostShellExecutionPlan ?? null) &&
    canonicalStringify(a.disposableSubstrate ?? null) ===
      canonicalStringify(b.disposableSubstrate ?? null)
  );
}
// LLM caller retry wiring lives in conversation-loop.ts scope. Tracked in follow-up issue for "LLM caller retry wiring" with max 2 retry / counter scope / args-change-reset contract.

// A Settings row, marked when its stored rule is inert (listed and removable, never matched).
function withInvalidReason(row: ScopedPermissionRule): ScopedPermissionRule {
  const reason = storedRuleInvalidReason(row);
  return reason === null ? row : { ...row, invalidReason: reason };
}

// The shell action a layer-3 allow-rule decision was evaluated for.
export interface ShellAllowRuleSubject {
  readonly toolName: string;
  readonly dialect: ShellRuleDialect;
  readonly command: string;
  readonly cwd: string;
}

export interface ShellAllowRuleAuthorization extends ShellAllowRuleSubject {
  readonly issuer: PermissionManager;
  readonly policyEpoch: string;
  readonly cwdIdentity: ShellWorkingDirectoryIdentity;
  readonly persistedPolicyVersions: readonly PersistedPolicyVersion[];
  // Identity of the plan whose sandbox-unavailable floor the saved rule answered.
  readonly floorPlanIdentity?: string;
  readonly gitBashExecutable?: GitBashExecutableProof;
  readonly headlessPlan?: HostShellExecutionPlan;
}

export function isShellAllowRulePolicyCurrent(
  authorization: ShellAllowRuleAuthorization,
): boolean {
  return authorization.issuer.getPolicyEpoch() === authorization.policyEpoch &&
    authorization.persistedPolicyVersions.every(isPersistedPolicyVersionCurrent) &&
    (authorization.headlessPlan === undefined || (isCurrentIssuedHostShellExecutionPlan(authorization.headlessPlan) &&
      (authorization.dialect !== "powershell" || isPowerShellStartupPinned(authorization.headlessPlan.platform, authorization.headlessPlan))));
}

// Remains live only under the issuing manager's policy and physical directory.
export function isShellAllowRuleAuthorizationCurrent(
  authorization: ShellAllowRuleAuthorization,
): boolean {
  return isShellAllowRulePolicyCurrent(authorization) &&
    matchesShellWorkingDirectoryIdentity(authorization.cwd, authorization.cwdIdentity);
}

// Host-issued decisions for a matched shell rule, bound to the action, policy and working directory.
const issuedShellAllowRuleDecisions = new WeakMap<
  PermissionCheckResult,
  ShellAllowRuleAuthorization
>();

// True when `result` is a live layer-3 allow-rule decision issued by `checkDetailed`.
export function isIssuedShellAllowRuleDecision(
  result: PermissionCheckResult | undefined,
  issuer?: PermissionManager,
): boolean {
  const authorization = result === undefined ? undefined : issuedShellAllowRuleDecisions.get(result);
  return authorization !== undefined &&
    (issuer === undefined || authorization.issuer === issuer) &&
    isShellAllowRuleAuthorizationCurrent(authorization);
}

// Verify and burn the allow-rule proof for one shell action. Delete before comparison so a mismatched or replayed attempt cannot probe or reuse it.
export function consumeIssuedShellAllowRuleDecision(
  result: PermissionCheckResult | undefined,
  expected: ShellAllowRuleSubject,
  issuer: Pick<PermissionManager, "getPolicyEpoch"> | undefined,
): ShellAllowRuleAuthorization | undefined {
  if (result === undefined) return undefined;
  const actual = issuedShellAllowRuleDecisions.get(result);
  if (actual === undefined) return undefined;
  issuedShellAllowRuleDecisions.delete(result);
  return actual.issuer === issuer &&
    isShellAllowRuleAuthorizationCurrent(actual) &&
    actual.toolName === expected.toolName &&
    actual.dialect === expected.dialect &&
    actual.command === expected.command &&
    actual.cwd === expected.cwd ? actual : undefined;
}

// The floor card's "This session" answer: later shells and hooks of that root conversation pass the sandbox-unavailable floor (and only it).
export interface FloorSessionGrant {
  readonly code: "sandbox-unavailable";
}

/** Which senders hold for themselves what they chose: for an answered card another own computer, for the isolation switch a paired phone too (2027-01-02). */
type HoldsItself = (connection: RemoteControllerAuthority | undefined) => boolean;

/** Who holds what a person allowed for a conversation or run: that scope itself, or the remote connection they answered over. A later connection has another share. */
function grantHolder(scope: string, connection: RemoteControllerAuthority | undefined, holdsItself: HoldsItself = isRemoteConnection): string {
  return connection?.kind === "tailnet-controller" && connection.pairedShare !== undefined && holdsItself(connection) ? `${scope}\0${connection.pairedShare.shareId}` : scope;
}
const scopeOfHolder = (holder: string): string => holder.split("\0", 1)[0] ?? holder;

// A floor session allow that `checkDetailed` issued for one shell action. Its provenance is the person's own "This session" answer on
// the floor card in this conversation; it is bound to this action and plan identity and stays live only under the issuing manager's policy epoch.
export interface FloorSessionAuthorization extends ShellAllowRuleSubject {
  readonly issuer: PermissionManager;
  readonly policyEpoch: string;
  readonly planIdentity: string;
  // Set when the proof is a card-free in-project read or this conversation's allow, not the floor's "This session" grant.
  readonly kind?: "conversation" | "in-project-read-only";
}

// Only an issued stage worktree read may use an approved root inside the Ave home, and the default workspace, which is the project folder of a
// conversation without a project (owner decision 2026-12-25).
function insideApprovedRoot(cwd: string, roots: readonly string[], stageWorktreeRead = false): boolean {
  try {
    const key = caseFoldForMatch(canonicalizePathForMatch(cwd));
    const within = (root: string) => { const base = caseFoldForMatch(canonicalizePathForMatch(root)).replace(/\/+$/, ""); return key === base || key.startsWith(`${base}/`); };
    return (stageWorktreeRead || !within(aveHome()) || within(resolve(aveHome(), "workspace"))) && roots.some(within);
  } catch { return false; }
}

const issuedFloorSessionDecisions = new WeakMap<PermissionCheckResult, FloorSessionAuthorization>();

// True when `result` is a live floor session allow issued by `checkDetailed`.
export function isIssuedFloorSessionDecision(result: PermissionCheckResult | undefined, issuer?: Pick<PermissionManager, "getPolicyEpoch">): boolean {
  const authorization = result === undefined ? undefined : issuedFloorSessionDecisions.get(result);
  return authorization !== undefined && (issuer === undefined || authorization.issuer === issuer) &&
    authorization.issuer.getPolicyEpoch() === authorization.policyEpoch;
}

// Verify and burn a floor session allow for one shell action. Delete before comparison so a mismatched or replayed attempt cannot probe or reuse it.
export function consumeIssuedFloorSessionDecision(
  result: PermissionCheckResult | undefined,
  expected: ShellAllowRuleSubject & { readonly planIdentity: string },
  issuer: Pick<PermissionManager, "getPolicyEpoch"> | undefined,
): FloorSessionAuthorization | undefined {
  if (result === undefined) return undefined;
  const actual = issuedFloorSessionDecisions.get(result);
  if (actual === undefined) return undefined;
  issuedFloorSessionDecisions.delete(result);
  return actual.issuer === issuer &&
    actual.issuer.getPolicyEpoch() === actual.policyEpoch &&
    actual.toolName === expected.toolName &&
    actual.dialect === expected.dialect &&
    actual.command === expected.command &&
    actual.cwd === expected.cwd &&
    actual.planIdentity === expected.planIdentity ? actual : undefined;
}

// Where a `Network(...)` rule is stored: the user rules, a project's rules, or a conversation's "This session" rules.
export type NetworkRuleScope = "user" | "project" | "session";
export interface NetworkPermissionEvaluation {
  permission: PermissionCheckResult;
  identity: string;
  reasonKey: string;
  destination: Readonly<{ host: string; port: number }>;
  rule?: { decision: "deny" | "ask" | "allow"; pattern: string; scope: NetworkRuleScope };
}

type NetworkRuleDecision = NonNullable<NetworkPermissionEvaluation["rule"]>;
type NetworkRuleSubject = { host: string; port: number; sessionId?: string; projectCwd?: string };
type NetworkPermissionDestination = { host: string; port: number; source: ToolSource; network: "public" | "local" | "unverified"; ruleScopes?: readonly NetworkRuleScope[] };

/** Whether a stored path grant falls under a removed root, sparing separately registered descendant roots. Shared by the prune and its preview. */
function pathGrantRemovalMatcher(root: string, preserveRoots: readonly string[] = []): (pattern: string) => boolean {
  // Dual-form roots (item-5): canonical (realpath'd) and raw (pathResolve only).
  const rootCanon = caseFoldForMatch(canonicalizePathForMatch(root));
  const rootRaw = caseFoldForMatch(resolve(root).replace(/\\/g, "/"));
  const preservedRoots = preserveRoots.flatMap((preserveRoot) => {
    try {
      const canonical = caseFoldForMatch(canonicalizePathForMatch(preserveRoot));
      const raw = caseFoldForMatch(resolve(preserveRoot).replace(/\\/g, "/"));
      // Only a genuine descendant may carve a hole in the removed root. Ignoring the root itself and unrelated paths prevents a malformed caller option from accidentally preserving the whole revoked scope.
      if (
        !isStrictPathDescendant(rootCanon, canonical)
        && !isStrictPathDescendant(rootRaw, raw)
      ) {
        return [];
      }
      return [{ canonical, raw }];
    } catch (error) {
      rethrowLocalityFailure(error);
      return [];
    }
  });
  // A multi-path grant (`apply_patch`) is pruned when ANY of its paths is under the removed root: it would otherwise keep authorizing that path.
  const isUnderRoot = (pattern: string): boolean =>
    extractGrantPaths(pattern).some((target) => isPathUnderRoot(target));
  const isPathUnderRoot = (target: string): boolean => {
    // A grant matches if EITHER form equals the root or places it under the root. The two forms are compared like-for-like (canonical↔canonical, raw↔raw) so a realpath'd stored grant and a raw stored grant are both caught. isStrictPathDescendant folds case defensively (item-7), so passing the already-folded strings is safe + idempotent.
    const targetCanon = caseFoldForMatch(canonicalizePathForMatch(target));
    const targetRaw = caseFoldForMatch(resolve(target).replace(/\\/g, "/"));
    const covered = targetCanon === rootCanon
      || targetRaw === rootRaw
      || isStrictPathDescendant(rootCanon, targetCanon)
      || isStrictPathDescendant(rootRaw, targetRaw);
    if (!covered) return false;
    const preserved = preservedRoots.some(
      (preserveRoot) => targetCanon === preserveRoot.canonical
        || isStrictPathDescendant(preserveRoot.canonical, targetCanon)
        || targetRaw === preserveRoot.raw
        || isStrictPathDescendant(preserveRoot.raw, targetRaw),
    );
    return !preserved;
  };
  return isUnderRoot;
}

/** 기본. Not 허용 or 자동, whatever this computer is set to. */
const OWN_COMPUTER_JOB_MODE: ExecutionMode = "strict";

/** Tools that change a file by what it holds, and answer with parts of it. */
/** A file closed for reading is refused however a command names it, one closed for changing where the command writes it. */
function savedRuleOfCommand(denies: SavedFileDenies | undefined): ((path: PermissionPathEvidence) => string | undefined) | undefined {
  if (denies === undefined) return undefined;
  return path => withLocalityDecision(() => {
    const spellings = [path.lexical, path.canonical, path.runtimePath ?? path.canonical];
    for (const kind of path.effect === "write" ? ["read", "edit"] as const : ["read"] as const) {
      const judge = closedByName(denies, kind);
      const rule = judge && spellings.map(judge).find(hit => hit !== undefined);
      if (rule !== undefined) return rule;
    }
    return undefined;
  });
}

/** Tools that change a file by what it holds. */
const CONTENT_EDIT_TOOLS: ReadonlySet<string> = new Set(["edit_file", "multi_edit", "apply_patch"]);

/**
 * An unattended stage's envelope, not the user's mode, decides everything except native shell and project-edit work. The
 * reviewer still runs there whatever the mode is (the stage asks it in place of a person).
 */
function unattendedLaneDecidesMode(request: PermissionDecisionRequest | undefined): boolean {
  return request?.unattended !== undefined && !isNativeShellRequest(request.tool) && !request.fileWrite?.headlessEdit;
}

/** A word of the command, quoted in a refusal: one line, cut when long. */
function unreadWord(written: string): string {
  const line = written.replace(/\s+/gu, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || "a part of it";
}

interface RefreshedPolicy {
  readonly policy: number;
  readonly memoryRules: number;
  readonly modes: number;
  readonly scopes: ReturnType<ProjectRuleScopes["getRevision"]>;
  readonly mode: ExecutionMode;
}

const policyIdentity = (state: RefreshedPolicy): string => `${state.policy + state.modes}:${state.scopes}:${state.mode}`;

const policyContextIdentity = (state: RefreshedPolicy): string =>
  `${state.policy + state.modes - state.memoryRules}:${state.scopes}:${state.mode}`;

const requestPolicyIdentity = (state: RefreshedPolicy, request: PermissionDecisionRequest | undefined): string =>
  request?.unattended ? `${state.policy - state.memoryRules}:${state.scopes}` : policyIdentity(state);

export class PermissionManager {
  private unattendedEffects?: ToolEffectResolver;

  setUnattendedToolEffectResolver(effects: ToolEffectResolver): void {
    this.unattendedEffects = effects;
  }
  private rules: PermissionRule[] = [];
  // The rules set in memory before the user file merges in (boot's standing allows): a refresh starts again from these.
  private baseRules: PermissionRule[] = [];
  private userRulesRefresh: Promise<void> | undefined;
  // Writes of the user rule file and user-rule reloads run one at a time, so no writer interleaves between a reload's read and its assignment.
  private readonly userRulesQueue = createSerialQueue();
  // Deny and ask rules active in memory that the file may not hold: inserted before their write, kept when that write fails. A reload
  // keeps them, because a fail-closed rule must never be dropped by a reload. Cleared when a later write persists it or it is removed in-app.
  private readonly unpersistedRestrictions: PermissionRule[] = [];
  // Unread deny rules fail admission closed for every tool category.
  private rulesLoadError: PermissionRulesFileCorruptError | undefined;
  // The file could not be read at start, so its saved mode is still to come. A mode chosen meanwhile wins.
  private savedModeUnread = false;
  private readonly projectRuleScopes: ProjectRuleScopes;
  private mode: ExecutionMode = "strict";
  // "Allow always" grants keyed by pattern → highest granted {@link GrantTier}. Was a flat `Set<string>` (category-blind). The Map structurally enforces the "1 grant, highest tier" invariant so a re-grant can only widen coverage (monotone), never desynchronize.
  private readonly alwaysAllowed = new Map<string, GrantTier>();
  // "This session" allow rules (`addSessionRule`), by requesting session. Held in memory only: they end with the session (`endSession`) or the app.
  private readonly sessionRules = new Map<string, { rules: PermissionRule[]; askSubjects: Set<string> }>();
  // "Allow for this run" rules (`addRunRule`), by template run. Memory only: read by the run's stage sessions, dropped when the run ends (`endRun`).
  private readonly runRules = new Map<string, PermissionRule[]>();
  // Sessions holding the sandbox-unavailable floor's "This session" grant (`addFloorSessionGrant`), kept apart from the rules: it
  // answers only that floor, and no rule answers the floor. Memory only, like the session rules. Each holds the shell containment
  // epoch it was given in: once shells gain or lose containment, the unavailability it answered has ended.
  private readonly floorSessionGrants = new Map<string, number>();
  // "Allow for this conversation" shell answers, by exact session: keys of command text, dialect, cwd and route. Memory only, never inherited.
  private readonly shellConversationGrants = new Map<string, Set<string>>();


  private readonly permissionsFilePath: string;
  private userRulesVersion: PersistedPolicyVersion | undefined;
  private persistedUserRules: readonly PermissionRule[] = [];
  // Reviewer evidence services, wired at boot.
  private reviewerClassifier: TracingRiskClassifier | null = null;
  private surfaceReviewer: RiskClassifier["reviewUserOwnedSurface"];
  readonly browserSites = new BrowserSitePermissions();
  private readonly userOwnedSurfaceChoices = new UserOwnedSurfaceStore();
  // The remote connections that hold any of the conversation and run allows, by holder.
  private readonly holdingConnections = new Map<string, RemoteControllerAuthority>();
  private readonly announcedEnds = new WeakSet<RemoteControllerAuthority>();
  private readonly conversationShellRoutes = new ConversationShellRouteStore();
  private reviewerDisabled = false;
  private reviewerModel: string | undefined;
  private reviewerUnavailableReason: string | undefined;
  private judgeDeps: JudgeEngineDeps | undefined;
  private readonly judgeBreaker = new JudgeCircuitBreaker(DEFAULT_JUDGE_SETTINGS.breaker);
  private resolveJudgeRootSession: (sessionId: string) => string = (sessionId) => sessionId;
  private verdictCache: VerdictCache | null = null;
  private reviewerVerdictCacheEnabled = true;
  private reviewerFollowsChat = true;
  private recentlyDenied: RecentlyDeniedStore | null = null;
  // A card may need to reobserve its initial request after its separate
  // reviewer token was spent. This map cannot authorize an unrelated call.
  private readonly nativeStages = new WeakMap<PermissionCheckResult, { request: PermissionDecisionRequest; native: NativePolicy; contextEpoch: string }>();
  private readonly pipelineRequests = new WeakMap<PermissionCheckResult, IssuedPipelineRequest>();
  private reviewerCacheScope: Record<string, unknown> = {};
  // Runtime degrade flag — true when the persisted reviewer mode is "llm" but boot wiring could not instantiate the LLM provider adapter (fresh install: no chat provider/key configured) and fell back to the rule classifier. Surfaced to the renderer (PermissionsTab banner) so the user understands the reviewer is running rule-only until they configure a provider. Reset to false on every successful "llm" wiring.
  private reviewerDegradedToRule = false;
  // Retained persisted reviewer preference for settings round trips; mode owns routing.
  private blockReadsOutsideWorkingDirectories = false;
  private currentPolicyGeneration = 0;
  private policyChanged: (() => void) | null = null;
  private get policyGeneration(): number { return this.currentPolicyGeneration; }
  private set policyGeneration(generation: number) {
    this.currentPolicyGeneration = generation;
    this.policyChanged?.();
  }
  // How many of those steps only added or dropped a memory-only allow rule of one conversation or one template run (`addSessionRule`,
  // `addRunRule`, `endRun`). Such a step changes nothing but what a fresh rule match returns, so an approval card that was open across it
  // can be judged again instead of refused (`getPolicyContextEpoch`).
  private memoryRuleGeneration = 0;
  private modeGeneration = 0;
  private permissionStoreError: string | undefined;
  private reviewerSettingsError: string | undefined;
  private reviewerReconfiguration: { chatRuntimeGeneration?: number } | undefined;
  private chatRuntimeReviewerGeneration = 0;
  private chatRuntimeReviewerHold: "pending" | "settled" | undefined;
  // Optional broadcast for memory-hit auto-approve disclosure.
  private broadcastUserApprovalHit: ((payload: UserApprovalHitPayload) => void) | null = null;
  // Architectural choke point for permission config fan-out — every persisted mutation through PermissionManager (addAlwaysAllowedPersist, addAlwaysDeniedPersist, removeRule) fires this callback so multi-window PermissionsTab refreshes without each call site re-implementing the broadcast wiring. Wired by boot from `ipc/domains/permissions.ts:broadcastPermissionConfigChanged`.
  private broadcastConfigChanged: (() => void) | null = null;
  // Every persisted rule change aborts all plugin bearer signals so captured keys release immediately; lazily recreate controllers for later resolves. Coarse revocation prevents stale closure-held credentials.
  private readonly pluginAbortControllers = new Map<string, AbortController>();
  private readonly pluginRevokeEpochs = new Map<string, number>();

  getPluginRevokeEpoch(pluginId: string): number {
    return this.pluginRevokeEpochs.get(pluginId) ?? 0;
  }

  constructor(permissionsFilePath?: string, private readonly readPermissionStoreError?: () => string | undefined, private readonly readReviewerSettingsError?: () => string | undefined) {
    this.permissionsFilePath =
      permissionsFilePath ?? defaultPermissionsFilePath();
    this.projectRuleScopes = new ProjectRuleScopes(dirname(this.permissionsFilePath));
    const initialVersion = capturePersistedPolicyVersion(this.permissionsFilePath);
    this.userRulesVersion = initialVersion?.digest === null ? initialVersion : undefined;
  }

  // Permission policy wire the Layer 5 reviewer agent. Call once at boot after loading settings. The executor checks hasReviewer before headless reviewer dispatch and fail-closes when the reviewer is absent.
  setReviewer(deps: {
    classifier: RiskClassifier;
    model?: string;
    cache: VerdictCache;
    recentlyDenied?: RecentlyDeniedStore;
    cacheScope?: Record<string, unknown>;
    verdictCacheEnabled?: boolean;
    followsChat?: boolean;
    // True when persisted mode is "llm" but wiring degraded to the rule classifier (provider/key not configured). Defaults to false so disabled and successfully configured callers clear it.
    degradedToRule?: boolean;
    // The user selected a reviewer model that cannot run (not offered, or its provider is not connected). Every review then fails as `unavailable` with this reason: the foreground asks with a modal, headless denies. No other model, and no rule-only classifier, stands in for the choice.
    unavailableReason?: string;
  }): void {
    this.reviewerClassifier = traceRiskClassifier(deps.classifier);
    this.surfaceReviewer = this.reviewerClassifier.reviewUserOwnedSurface;
    this.reviewerDisabled = deps.classifier instanceof UnavailableRiskClassifier;
    this.reviewerModel = deps.model;
    this.reviewerUnavailableReason = deps.unavailableReason;
    this.verdictCache = deps.cache;
    this.reviewerVerdictCacheEnabled = deps.verdictCacheEnabled ?? true;
    this.reviewerFollowsChat = deps.followsChat ?? true;
    this.recentlyDenied = deps.recentlyDenied ?? null;
    this.reviewerCacheScope = deps.cacheScope ?? {};
    this.reviewerDegradedToRule = deps.degradedToRule ?? false;
    this.policyGeneration += 1;
  }

  setJudge(deps: JudgeEngineDeps, resolveRootSessionId?: (sessionId: string) => string): void {
    this.judgeDeps = deps;
    this.resolveJudgeRootSession = resolveRootSessionId ?? ((sessionId) => sessionId);
    this.policyGeneration += 1;
  }

  getJudgeBreaker(limits?: JudgeBreakerSettings): JudgeCircuitBreaker {
    if (limits) this.judgeBreaker.setLimits(limits);
    return this.judgeBreaker;
  }

  // Whose reviewer breaker a session counts on. A session of a template run (a stage session of either lane, or a sub-agent under
  // one) counts on its own: three blocks in one stage do not pause its siblings, nor a sub-agent's its stage (owner decision
  // 2026-11-16). Every other session shares its root's, as before.
  private judgeBreakerSession(sessionId: string): string {
    return runSessionOf(sessionId) !== undefined ? sessionId : this.resolveJudgeRootSession(sessionId);
  }

  /** `began`: when the conversation began, where that is earlier than its first turn in this process. */
  beginPermissionTurn(sessionId: string, began = Infinity): void {
    this.judgeBreaker.beginTurn(this.judgeBreakerSession(sessionId));
    if (!this.runsBegan.has(sessionId)) this.runsBegan.set(sessionId, Math.min(Date.now(), began));
  }
  /** When each conversation that this process ran a turn of began. */
  private readonly runsBegan = new Map<string, number>();

  // A stage session linked to its run: its own reviewer count starts here. Its turns never pass the depth-0 reset.
  beginRunSessionReview(sessionId: string): void {
    if (!isRunStageSession(sessionId)) throw new JudgeContractError("A run session's review starts after the run linked it");
    this.judgeBreaker.beginTurn(sessionId);
  }

  // The stage session ended: its count goes with it.
  endRunSessionReview(sessionId: string): void {
    this.judgeBreaker.forget(sessionId);
  }

  isAutomatedApprovalPaused(sessionId?: string): boolean {
    return this.getAutomatedApprovalPauseReason(sessionId) !== undefined;
  }

  getAutomatedApprovalPauseReason(sessionId?: string): "consecutive" | "total" | undefined {
    return sessionId === undefined ? undefined : this.judgeBreaker.pauseReason(this.judgeBreakerSession(sessionId));
  }

  hasJudge(category?: ToolCategory): boolean {
    const settings = this.judgeDeps?.settings;
    return Boolean(settings && (settings.chain.length > 0 || this.judgeDeps?.chainRejected || this.judgeDeps?.settingsUnreadable) &&
      (category === undefined ||
        ((category === "shell" || category === "write" || category === "network") &&
          (this.judgeDeps?.settingsUnreadable || settings.categories[category]))));
  }

  private usesReviewerBaseline(category: ToolCategory): boolean {
    return this.reviewerDisabled || !this.hasJudge(category);
  }

  private reviewFollowsChat(category: ToolCategory, baseline = false): boolean {
    return this.reviewerFollowsChat && (baseline || this.usesReviewerBaseline(category) ||
      this.judgeDeps?.settings.mode === "shadow" ||
      this.judgeDeps?.chain.some(({ judge, settings }) => judge instanceof BuiltinLlmJudge && settings.model === undefined) === true);
  }

  // Whether the reviewer is currently running rule-only because the persisted "llm" mode could not be wired (provider/key absent). Read by the reviewer-show IPC to surface the degrade banner in PermissionsTab.
  isReviewerDegradedToRule(): boolean {
    return this.reviewerDegradedToRule;
  }

  hasReviewer(): boolean {
    return (
      this.hasJudge() || (this.reviewerClassifier !== null &&
      this.verdictCache !== null)
    );
  }

  // Always check sensitive paths and effect-aware directory scope, even without a manager instance; callers supply canonical/case-folded targets and current allowed roots, with no new filesystem lookup. Return first hits; callers own audit and approval mutations.
  // Reads use hard denies rather than directory fencing unless configured otherwise; report unfenced outside-scope reads separately for audit, never as write hits.
  static checkPathScope(args: {
    canonicalTargets: readonly { filePath: string; canonicalPath: string }[];
    allowedDirectories: readonly string[];
    // What the invocation will DO with these targets. A `read` is bounded by Layer 0 alone unless the user re-fences reads; a `write` is confined to `allowedDirectories` exactly as it always was.
    effect: PathEffect;
    // The user setting that re-fences reads.
    blockReadsOutsideWorkingDirectories: boolean;
    // A job from another of the owner's computers: its folder alone, without the saved conversations other reads reach.
    folderOnly?: boolean;
  }): {
    sensitiveHit: { filePath: string; pattern: string } | null;
    outOfAllowed: { filePath: string; canonicalPath: string } | null;
    readOutsideScope: { filePath: string; canonicalPath: string } | null;
    outsidePaths: readonly string[];
  } {
    return withLocalityDecision(() => {
      let sensitiveHit: { filePath: string; pattern: string } | null = null;
      for (const target of args.canonicalTargets) {
        const pattern = isAdmissionDeniedPath(target.canonicalPath, args.effect);
        if (pattern) {
          sensitiveHit = { filePath: target.filePath, pattern };
          break;
        }
      }
      const scope = {
        directories: args.allowedDirectories,
        blockReadsOutsideWorkingDirectories: args.blockReadsOutsideWorkingDirectories,
      };
      let outOfAllowed: { filePath: string; canonicalPath: string } | null = null;
      let readOutsideScope: { filePath: string; canonicalPath: string } | null = null;
      // Every target outside, in order. The first one decides, as before; the rest is display data for the approval card's sentence.
      const outsidePaths: string[] = [];
      for (const target of args.canonicalTargets) {
        if (args.folderOnly ? !isPathAllowed(target.canonicalPath, scope) : !isPathAllowedForEffect(target.canonicalPath, scope, args.effect)) {
          outOfAllowed ??= { filePath: target.filePath, canonicalPath: target.canonicalPath };
          outsidePaths.push(target.filePath);
          continue;
        }
        // Past the first outside target nothing more is judged for the audit fact below, as when the walk ended there.
        if (outOfAllowed !== null) continue;
        // The same target asked as a write. When the two answers differ, the directory list did refuse this path and only the read/write asymmetry admitted it — which is the fact the audit row records.
        if (
          readOutsideScope === null &&
          args.effect === "read" &&
          !isPathAllowedForEffect(target.canonicalPath, scope, "write")
        ) {
          readOutsideScope = { filePath: target.filePath, canonicalPath: target.canonicalPath };
        }
      }
      return { sensitiveHit, outOfAllowed, readOutsideScope, outsidePaths };
    });
  }

  // Boot propagates the persisted reviewer preference without creating another routing policy.
  // Re-fence read-tier path operands to the allowed directories. Boot reads `permissions.blockReadsOutsideWorkingDirectories` from `~/.ave/config/settings.json` and pushes it here, alongside other permission settings, so the enforcement path never re-reads the file per tool call. It ships OFF: a read reaches any path Layer 0 permits.
  setBlockReadsOutsideWorkingDirectories(value: boolean): void {
    if (this.blockReadsOutsideWorkingDirectories !== value) this.policyGeneration += 1;
    this.blockReadsOutsideWorkingDirectories = value;
  }

  getBlockReadsOutsideWorkingDirectories(): boolean {
    return this.blockReadsOutsideWorkingDirectories;
  }

  /** Called at every change of mode, rules or routes, whether or not a window shows it. */
  setOnPolicyChanged(fn: () => void): void {
    this.policyChanged = fn;
  }

  // Wire the permission-config fan-out. Called once at boot; see broadcastConfigChanged for what fires it.
  setBroadcastConfigChanged(fn: () => void): void {
    this.broadcastConfigChanged = fn;
  }

  // Wire the renderer broadcast for memory-hit auto-approve disclosure. Called once at boot. When set, every user-approval memory hit emits `ave:permissions:user-approval-hit` to the renderer and a console.info log.
  setBroadcastUserApprovalHit(fn: (payload: UserApprovalHitPayload) => void): void {
    this.broadcastUserApprovalHit = fn;
  }

  // SINGLE PRODUCER of the memory-hit auto-approve disclosure. A stored user approval can skip the ask from TWO lanes: the reviewer lane (dispatchReviewer) and the foreground approval lane (`tools/pipeline/approval-memory-skip.ts`). Both read the SAME Store B entry under the same key, so both owe the user the same disclosure — one lane announcing it while the other silently auto-approves is the bug this method closes. Both lanes call HERE rather than each holding their own broadcast, so the console line and the renderer toast cannot drift apart.
  discloseUserApprovalHit(payload: UserApprovalHitPayload): void {
    console.info(
      `[permission] memory-hit auto-approve: ${payload.toolName} (scope=${payload.scope}, verdict=${payload.verdictAtApproval})`,
    );
    try {
      this.broadcastUserApprovalHit?.(payload);
    } catch {
      // broadcast failure must not block tool execution
    }
  }

  // Return the AbortSignal that will fire when this plugin's outstanding bearer leases must be aborted (i.e. on any permission rule change). Lazily creates the controller on first call. Callers combine this signal with the caller-provided per-request signal via `AbortSignal.any` so the bearer's `release` runs on whichever triggers first. The controller is recreated after every abort, so the returned signal is stable only across the current "lease epoch" — the next call after an abort gets a fresh signal.
  getPluginRevokeSignal(pluginId: string): AbortSignal {
    let controller = this.pluginAbortControllers.get(pluginId);
    if (!controller) {
      controller = new AbortController();
      this.pluginAbortControllers.set(pluginId, controller);
    }
    return controller.signal;
  }

  // Abort the named plugin's outstanding bearer leases and recreate a fresh controller so the next `getPluginRevokeSignal` call returns an un-aborted signal. The abort reason is wrapped in `Error('permission-revoked: <reason>')` so downstream listeners that surface `signal.reason` see a structured, human-readable cause.
  revokePluginAccess(pluginId: string, reason: string): void {
    this.pluginRevokeEpochs.set(pluginId, this.getPluginRevokeEpoch(pluginId) + 1);
    const controller = this.pluginAbortControllers.get(pluginId);
    if (!controller) return;
    try {
      controller.abort(new Error(`permission-revoked: ${reason}`));
    } catch {
      // AbortController.abort never throws in practice; the catch is defense-in-depth so a bad polyfill can't break the mutation path.
    }
    // Recreate so the NEXT resolve gets an un-aborted controller. Without this, every subsequent resolve would receive the already-aborted signal and fire release before the bearer is ever read.
    this.pluginAbortControllers.set(pluginId, new AbortController());
  }

  // Abort every known plugin's outstanding bearer leases. Called from the persisted-mutation entry points (addAlwaysAllowedPersist, addAlwaysDeniedPersist, removeRule) so any rule change invalidates outstanding bearers across all plugins (coarse but safe — the alternative is per-rule plugin-id resolution which is fragile when rules use glob patterns that can match any future plugin's tool names).
  revokeAllPluginAccess(reason: string): void {
    for (const pluginId of [...this.pluginAbortControllers.keys()]) {
      this.revokePluginAccess(pluginId, reason);
    }
  }

  getRecentlyDenied(): RecentlyDeniedStore | null {
    return this.recentlyDenied;
  }

  // Permission policy accessor for the verdict cache. Used by the slash handler when the user changes settings and we need to drop stale entries.
  getVerdictCache(): VerdictCache | null {
    return this.verdictCache;
  }

  // Settings

  setMode(mode: ExecutionMode): void {
    this.savedModeUnread = false;
    if (this.mode === mode) return;
    this.modeGeneration += 1;
    this.mode = mode;
    this.policyChanged?.();
  }

  getMode(): ExecutionMode {
    return this.mode;
  }

  /** The mode one call is judged by. A job from another of the owner's computers has its own (owner decision 2026-12-23). */
  private modeFor(context: Pick<PermissionCheckContext, "remoteControllerAuthority">): ExecutionMode {
    return isOwnComputerJob(context.remoteControllerAuthority) ? OWN_COMPUTER_JOB_MODE : this.mode;
  }

  beginReviewerReconfiguration(): object {
    const token = Object.freeze({
      chatRuntimeGeneration: this.chatRuntimeReviewerHold === "settled" ? this.chatRuntimeReviewerGeneration : undefined,
    });
    this.reviewerReconfiguration = token;
    this.policyGeneration += 1;
    return token;
  }

  completeReviewerReconfiguration(token: object): void {
    const current = this.reviewerReconfiguration;
    if (current === undefined || token !== current) {
      this.reviewerReconfiguration ??= Object.freeze({});
      this.policyGeneration += 1;
      throw new JudgeContractError("Reviewer reconfiguration requires its current host token");
    }
    this.reviewerReconfiguration = undefined;
    if (current.chatRuntimeGeneration === this.chatRuntimeReviewerGeneration) {
      this.chatRuntimeReviewerHold = undefined;
    }
    this.policyGeneration += 1;
  }

  beginChatRuntimeReviewerReconfiguration(routeChanged: boolean): number | undefined {
    if (!routeChanged && this.chatRuntimeReviewerHold !== "pending") return undefined;
    this.chatRuntimeReviewerHold = "pending";
    return ++this.chatRuntimeReviewerGeneration;
  }

  settleChatRuntimeReviewerReconfiguration(generation: number): void {
    if (generation === this.chatRuntimeReviewerGeneration && this.chatRuntimeReviewerHold === "pending") {
      this.chatRuntimeReviewerHold = "settled";
    }
  }

  isChatRuntimeReviewerHeld(): boolean {
    return this.chatRuntimeReviewerHold !== undefined;
  }

  getRationaleReviewerRouteGeneration(): number {
    return this.reviewerFollowsChat ? this.chatRuntimeReviewerGeneration : 0;
  }

  // Monotonic host policy identity for sealed rationale revalidation.
  getPolicyEpoch(): string {
    return policyIdentity(this.refreshedPolicy());
  }

  // The policy epoch without the memory-only rule steps. Equal before and after: every change in between was a conversation's or a
  // run's own memory-only allow rule, which a fresh permission check of the pending call reads. Different: something else changed
  // (a setting, a mode, a saved rule, a grant, the reviewer), and an answer given across it is refused.
  getPolicyContextEpoch(): string {
    return policyContextIdentity(this.refreshedPolicy());
  }

  private requestPolicyEpoch(request: PermissionDecisionRequest | undefined): string {
    return requestPolicyIdentity(this.refreshedPolicy(), request);
  }

  /** The state every identity is formed from, always read after the settings were asked. */
  private refreshedPolicy(): RefreshedPolicy {
    this.refreshSettingsErrors();
    return {
      policy: this.policyGeneration, memoryRules: this.memoryRuleGeneration, modes: this.modeGeneration,
      scopes: this.projectRuleScopes.getRevision(), mode: this.mode,
    };
  }

  /** One decision, so that both questions may be answered from one reading of the settings. */
  private refreshSettingsErrors(): void {
    try {
      withLocalityDecision(() => {
        this.refreshPermissionStoreError();
        this.refreshReviewerSettingsError();
      });
    } catch (error) {
      // A failed drive query spoils the whole decision. Both questions have recorded by then that the settings could not be read.
      if (!isLocalityFailure(error)) throw error;
    }
  }

  /** Which parts of the policy moved since a decision was issued, by name only. */
  private changedSince(issued: { request: PermissionDecisionRequest; policyEpoch: string; chatRuntimeGeneration?: number }): string[] {
    const now = this.requestPolicyEpoch(issued.request).split(":");
    const parts = ["saved rules or settings", "project rules", "mode"].filter((_, index) => issued.policyEpoch.split(":")[index] !== now[index]);
    if (issued.chatRuntimeGeneration !== undefined && issued.chatRuntimeGeneration !== this.chatRuntimeReviewerGeneration) parts.push("reviewer");
    return parts;
  }

  private refreshReviewerSettingsError(): string | undefined {
    let error: string | undefined;
    try { error = this.readReviewerSettingsError?.(); }
    catch { error = "Permission reviewer settings could not be read."; }
    if (error !== this.reviewerSettingsError) {
      this.reviewerSettingsError = error;
      this.policyGeneration += 1;
    }
    return error;
  }

  private refreshPermissionStoreError(): string | undefined {
    let error: string | undefined;
    try {
      error = this.readPermissionStoreError?.();
    } catch {
      error = "Permission settings could not be read.";
    }
    if (error !== this.permissionStoreError) {
      this.permissionStoreError = error;
      this.policyGeneration += 1;
    }
    return error;
  }

  setRules(rules: PermissionRule[]): void {
    this.baseRules = rules.map((rule) => ({ ...rule }));
    this.rules = rules.map((rule) => ({ ...rule }));
    this.policyGeneration += 1;
  }

  getVisibilityDenyRules(): DenyRule[] {
    return this.rules
      // A specifier deny (`Bash(rm *)`) restricts some calls of a tool; it must never hide the whole tool from the model.
      .filter((rule) => rule.action === "deny" && !rule.source && !isRuleSpecifier(rule.pattern))
      .map((rule) => ({ pattern: rule.pattern }));
  }

  // Persistent Rule Management

  // Add a tool-name pattern as a persistent allow rule. Update the in-memory allow cache only after permissions.json is persisted. `tier` records how broadly the grant applies. It defaults to `"write"` so the non-executor callers (slash `/allow`, the PermissionsTab addRule IPC) keep their category-blind grant (grandfather). The executor passes requiredTier(invocationCategory) so a grant made on a read tool is read-tier. Re-granting is monotone: the tier is only ever upgraded (read→ write), never downgraded — a downgrade must go through removeRule.
  async addAlwaysAllowedPersist(pattern: string, tier: GrantTier = "write"): Promise<void> {
    if (isRuleSpecifier(pattern)) {
      await this.addRulePersist({ pattern, action: "allow" }, { kind: "user" });
      return;
    }
    // Persisted rule list: add or upgrade allow rules while preserving monotone tiers.
    await this.updateRulesFile((file) => {
      const existing = file.rules.find(
        (r) => r.action === "allow" && r.pattern === pattern && !r.source,
      );
      if (existing) {
        // Upgrade only — never downgrade a saved grant. A legacy/absent tier grandfathers to write, so a "read" re-grant onto it is a no-op.
        if (tierRank(tier) > tierRank(normalizeTier(existing.tier))) {
          existing.tier = tier;
        }
      } else {
        file.rules.push({ pattern, action: "allow", tier });
      }
    });
    // In-memory cache is updated only after the durable write succeeds. maxTier keeps the invariant that the Map holds the highest granted tier.
    this.alwaysAllowed.set(pattern, maxTier(this.alwaysAllowed.get(pattern), tier));
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
    // A rule change aborts outstanding bearers so plugins re-resolve their keys under the new policy. An allow rule going wider is benign but still needs the next bearer to reflect the new state.
    this.revokeAllPluginAccess(`allow-rule-added:${pattern}`);
  }

   // Add a tool-name pattern as a persistent deny rule. Update the in-memory rules array and permissions.json together.
  async addAlwaysDeniedPersist(pattern: string): Promise<void> {
    if (isRuleSpecifier(pattern)) {
      await this.addRulePersist({ pattern, action: "deny" }, { kind: "user" });
      return;
    }
    // In-memory: insert at the front of the rules array so deny has priority.
    const exists = this.rules.some(
      (r) => r.action === "deny" && r.pattern === pattern && !r.source,
    );
    if (!exists) {
      this.rules.unshift({ pattern, action: "deny" });
      this.policyGeneration += 1;
    }
    const restriction = { pattern, action: "deny" as const };
    if (!this.unpersistedRestrictions.some((r) => sameRule(r, restriction))) this.unpersistedRestrictions.push(restriction);
    // Persistent file.
    await this.updateRulesFile((file) => {
      const fileExists = file.rules.some(
        (r) => r.action === "deny" && r.pattern === pattern && !r.source,
      );
      if (!fileExists) {
        file.rules.unshift({ pattern, action: "deny" });
      }
    });
    this.forgetUnpersisted(restriction);
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
    // Deny added → outstanding bearers MUST be aborted so a plugin that held a bearer captured in a closure can't continue calling the upstream provider after the user revoked access.
    this.revokeAllPluginAccess(`deny-rule-added:${pattern}`);
  }

  // Persist a tool-name ask rule before making it active in the current session.
  async addAlwaysAskedPersist(pattern: string): Promise<void> {
    if (isRuleSpecifier(pattern)) {
      await this.addRulePersist({ pattern, action: "ask" }, { kind: "user" });
      return;
    }
    if (pattern.length === 0 || pattern.length > 128 || /\s/.test(pattern)) {
      throw new Error("Invalid tool rule pattern");
    }
    const rule = { pattern, action: "ask" as const };
    await this.updateRulesFile((file) => {
      if (!file.rules.some((existing) => existing.pattern === pattern && existing.action === "ask" && !existing.source)) {
        file.rules.unshift(rule);
      }
    });
    if (!this.rules.some((existing) => existing.pattern === pattern && existing.action === "ask" && !existing.source)) {
      this.rules.unshift(rule);
    }
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
    this.revokeAllPluginAccess(`ask-rule-added:${pattern}`);
  }

  // Remove a persistent rule by pattern and action.
  // add a rules-language rule (`Bash(git status *)`, deny/ask/allow) to the user-global scope (permissions.json) or a project's rule file in Ave home. Validation (canonical spelling, enforced kind, refused allow prefixes) runs before anything is written; the live state changes only after the durable write succeeds.
  async addRulePersist(
    rule: Pick<PermissionRule, "pattern" | "action" | "gitBashExecutable">,
    scope: { kind: "user" } | { kind: "project"; projectCwd: string; expectedProjectRoot?: ProjectRuleRootBinding },
    authority?: ApprovalPersistenceGuard,
  ): Promise<void> {
    const validated = validatePermissionRule(withCurrentShellRuleVersion({ pattern: rule.pattern, action: rule.action,
      ...(rule.gitBashExecutable === undefined ? {} : { gitBashExecutable: rule.gitBashExecutable }),
    }));
    if (!isRuleSpecifier(validated.pattern)) {
      throw new Error(`addRulePersist takes rules-language specifiers; got legacy pattern ${validated.pattern}`);
    }
    const spec = parseRuleSpecifier(validated.pattern);
    if (scope.kind === "user" && spec.kind === "bash" && spec.gitBash !== undefined) {
      throw new Error("These shell rules require project scope.");
    }
    if (spec.kind === "bash" && spec.gitBash !== undefined && validated.gitBashExecutable?.sha256 === undefined) {
      throw new Error("These shell rules require a verified executable.");
    }
    if (scope.kind === "project") {
      await this.projectRuleScopes.addRule(scope.projectCwd, validated, authority, scope.expectedProjectRoot);
    } else {
      await this.updateRulesFile((file) => {
        if (!file.rules.some((r) => r.pattern === validated.pattern && r.action === validated.action && !r.source && isCurrentShellRule(r))) {
          file.rules = file.rules.filter((r) => !(r.pattern === validated.pattern && r.action === validated.action && !r.source));
          if (validated.action === "allow") file.rules.push(validated);
          else file.rules.unshift(validated);
        }
      }, authority);
      if (!this.rules.some((r) => r.pattern === validated.pattern && r.action === validated.action && !r.source && isCurrentShellRule(r))) {
        this.rules = this.rules.filter((r) => !(r.pattern === validated.pattern && r.action === validated.action && !r.source));
        if (validated.action === "allow") this.rules.push(validated);
        else this.rules.unshift(validated);
      }
    }
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
    this.revokeAllPluginAccess(`rule-added:${validated.action}:${validated.pattern}`);
  }

  // Add a validated shell or network allow rule for one conversation; prefixes apply on host and sandbox routes.
  addSessionRule(sessionId: string, pattern: string, connection?: RemoteControllerAuthority): void {
    if (sessionId.length === 0) throw new Error("A session rule requires its conversation session");
    const validated = validatePermissionRule(withCurrentShellRuleVersion({ pattern, action: "allow" }));
    const spec = isRuleSpecifier(validated.pattern) ? parseRuleSpecifier(validated.pattern) : undefined;
    if (spec?.kind !== "bash" && spec?.kind !== "powershell" && spec?.kind !== "network") {
      throw new Error(`A session rule must be a Bash(...), PowerShell(...) or Network(...) rule; got ${validated.pattern}`);
    }
    // Command choices belong to the exact acting session.
    const holder = this.holderFor(sessionId, connection);
    const session = this.sessionRules.get(holder) ?? { rules: [], askSubjects: new Set<string>() };
    const { rules } = session;
    if (!rules.some((rule) => rule.pattern === validated.pattern && isCurrentShellRule(rule))) {
      const previous = rules.findIndex((rule) => rule.pattern === validated.pattern);
      if (previous >= 0) rules.splice(previous, 1);
      rules.push(validated);
    }
    this.sessionRules.set(holder, session);
    this.policyGeneration += 1;
    this.memoryRuleGeneration += 1;
    this.broadcastConfigChanged?.();
  }

  rememberAskRuleAnswer(answer: StandingAnswer, action: string, subject: string, sessionId: string, connection?: RemoteControllerAuthority): boolean {
    const facts = spendStandingAnswer(answer, "ask-rule-conversation", action);
    const issued = facts && this.pipelineRequests.get(facts.fresh);
    if (facts?.decision.choice !== "allow-session" || !issued || issued.policyEpoch !== this.getPolicyEpoch() ||
        issued.request.headless || issued.request.sessionId !== sessionId || issued.request.askRuleSubject !== subject ||
        sessionAuthorityWithheld(sessionId, approvalConversationRoot(sessionId))) return false;
    const holder = this.holderFor(sessionId, connection);
    const session = this.sessionRules.get(holder) ?? { rules: [], askSubjects: new Set<string>() };
    session.askSubjects.add(subject);
    this.sessionRules.set(holder, session);
    return true;
  }

  // Add a validated shell or network allow rule for the template run the session is a stage of ("Allow for this run", owner decision
  // 2026-11-16). The run is the host's membership record for that session; a session of no live attended run adds none.
  addRunRule(sessionId: string, pattern: string, connection?: RemoteControllerAuthority): void {
    const holder = this.holderFor(requireRunGrantKey(sessionId), connection);
    const validated = validatePermissionRule(withCurrentShellRuleVersion({ pattern, action: "allow" }));
    const spec = isRuleSpecifier(validated.pattern) ? parseRuleSpecifier(validated.pattern) : undefined;
    if (spec?.kind !== "bash" && spec?.kind !== "powershell" && spec?.kind !== "network") {
      throw new Error(`A run rule must be a Bash(...), PowerShell(...) or Network(...) rule; got ${validated.pattern}`);
    }
    const rules = this.runRules.get(holder) ?? [];
    if (!rules.some((rule) => rule.pattern === validated.pattern && isCurrentShellRule(rule))) {
      const previous = rules.findIndex((rule) => rule.pattern === validated.pattern);
      if (previous >= 0) rules.splice(previous, 1);
      rules.push(validated);
    }
    this.runRules.set(holder, rules);
    this.policyGeneration += 1;
    this.memoryRuleGeneration += 1;
    this.broadcastConfigChanged?.();
  }

  // The run is over: its "Allow for this run" rules end with it.
  endRun(runKey: string): boolean {
    let dropped = false;
    for (const held of this.runRules.keys()) if (scopeOfHolder(held) === runKey) dropped = this.runRules.delete(held) || dropped;
    this.forgetConnections((scope) => scope === runKey);
    if (dropped) {
      this.policyGeneration += 1;
      this.memoryRuleGeneration += 1;
      this.broadcastConfigChanged?.();
    }
    return dropped;
  }

  // The "This session" rules a decision may read, and after them the "Allow for this run" rules of the attended template run the
  // session is a live stage of. A scheduled wake turn reads only their deny and ask rules: it does not inherit the conversation's
  // session allows or a run's (permission tree, delegated work), and the decision order is unchanged.
  private sessionRulesInScope(sessionId: string | undefined, controller?: RemoteControllerAuthority): readonly PermissionRule[] {
    if (sessionId === undefined) return [];
    const runKey = runGrantKeyOfSession(sessionId);
    const rules = [...this.holdersFor(sessionId, controller).flatMap((holder) => this.sessionRules.get(holder)?.rules ?? []),
      ...(runKey === undefined ? [] : this.holdersFor(runKey, controller).flatMap((holder) => this.runRules.get(holder) ?? []))];
    return sessionAuthorityWithheld(sessionId, approvalConversationRoot(sessionId)) ? rules.filter((rule) => rule.action !== "allow") : rules;
  }

  private holderFor(scope: string, connection: RemoteControllerAuthority | undefined, holdsItself?: HoldsItself): string {
    const holder = grantHolder(scope, connection, holdsItself);
    if (connection !== undefined && holder !== scope) this.holdingConnections.set(holder, connection);
    return holder;
  }

  // Whose allows a turn may use. What was answered at this computer serves the conversation. What was answered over a remote connection
  // (owner decision 2026-12-24) serves the turns sent over it, and those started at this computer while it lasts; no phone, no other connection.
  private holdersFor(scope: string, controller: RemoteControllerAuthority | undefined, holdsItself: HoldsItself = isRemoteConnection): readonly string[] {
    if (controller !== undefined) return holdsItself(controller) ? [grantHolder(scope, controller, holdsItself), scope] : [scope];
    return [scope, ...[...this.holdingConnections].flatMap(([holder, connection]) =>
      scopeOfHolder(holder) === scope && isRemoteControllerAuthorityCurrent(connection) ? [holder] : [])];
  }

  /** A pairing may have ended, and what it held with it: windows that show a choice of it ask again. */
  announceEndedConnections(): void {
    const ended = [...this.holdingConnections.values()].filter((connection) => !this.announcedEnds.has(connection) && !isRemoteControllerAuthorityCurrent(connection));
    if (ended.length === 0) return;
    for (const connection of ended) this.announcedEnds.add(connection);
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
  }

  private forgetConnections(ended: (scope: string) => boolean): void {
    for (const holder of this.holdingConnections.keys()) if (ended(scopeOfHolder(holder))) this.holdingConnections.delete(holder);
  }

  // Record the floor card's "This session" answer for its own session (host-derived from the pending card).
  addFloorSessionGrant(sessionId: string, grant: FloorSessionGrant, connection?: RemoteControllerAuthority): void {
    if (sessionId.length === 0) throw new Error("A floor session grant requires its conversation session");
    if (grant.code !== "sandbox-unavailable") throw new Error("A floor session grant answers only the sandbox-unavailable floor");
    this.floorSessionGrants.set(this.holderFor(sessionId, connection), getShellContainmentEpoch());
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
  }

  // Record a shell card's "Allow for this conversation" answer (host-derived subject from the pending card).
  addShellConversationGrant(sessionId: string, subject: string, connection?: RemoteControllerAuthority): void {
    if (sessionId.length === 0) throw new Error("A conversation shell grant requires its conversation session");
    const holder = this.holderFor(sessionId, connection);
    const subjects = this.shellConversationGrants.get(holder) ?? new Set<string>();
    subjects.add(subject);
    this.shellConversationGrants.set(holder, subjects);
    this.policyGeneration += 1;
    this.memoryRuleGeneration += 1;
    this.broadcastConfigChanged?.();
  }

  private holdsShellConversationGrant(sessionId: string, subject: string, controller: RemoteControllerAuthority | undefined): boolean {
    if (sessionAuthorityWithheld(sessionId, approvalConversationRoot(sessionId))) return false;
    return this.holdersFor(sessionId, controller).some((holder) => this.shellConversationGrants.get(holder)?.has(subject) === true);
  }

  // A scheduled wake turn inherits no floor session grant, like the other session allows.
  private holdsFloorSessionGrant({ sessionId, remoteControllerAuthority }: PermissionCheckContext): boolean {
    if (sessionId === undefined || sessionAuthorityWithheld(sessionId, approvalConversationRoot(sessionId))) return false;
    const epoch = getShellContainmentEpoch();
    return this.holdersFor(sessionId, remoteControllerAuthority).some((holder) => this.floorSessionGrants.get(holder) === epoch);
  }

  conversationShellRouteBlocker(sessionId: string): ConversationShellRouteBlocker | undefined {
    if (isWorkloadBrokerActive()) return "workload-broker-active";
    if (turnExtensionPolicyContext.getStore()?.unattendedStage
      || sessionAuthorityWithheld(sessionId, approvalConversationRoot(sessionId))
      || runSessionOf(sessionId) !== undefined) return "session-authority-withheld";
    return undefined;
  }

  /** The route for a turn that `controller` sent, or for one of this computer; whose switch counts for it is decided as for an allow (`holdersFor`). */
  conversationShellRoute(sessionId: string | undefined, controller?: RemoteControllerAuthority): ConversationShellRoute {
    return sessionId !== undefined && isRemoteControllerAuthorityCurrent(controller)
      && this.holdersFor(sessionId, controller, isOwnersConnection).some((holder) => this.conversationShellRoutes.get(holder) === "host")
      && this.conversationShellRouteBlocker(sessionId) === undefined
      ? "host"
      : "contained";
  }

  selectConversationShellRoute(sessionId: string, controller?: RemoteControllerAuthority) {
    return this.conversationShellRoutes.select(sessionId, () => this.conversationShellRoute(sessionId, controller));
  }

  /** Turned off over a remote connection, isolation is off for its turns and for those of this computer while it lasts; whoever turns it on turns it on for the conversation. */
  setConversationShellRoute(sessionId: string, route: ConversationShellRoute, connection?: RemoteControllerAuthority): void {
    const blocker = this.conversationShellRouteBlocker(sessionId);
    if (blocker === "workload-broker-active") throw new Error("The workload broker requires isolated commands");
    if (blocker !== undefined) throw new Error("Conversation shell route authority is withheld");
    const changed = route === "host"
      ? this.conversationShellRoute(sessionId, connection) !== "host" && this.conversationShellRoutes.set(sessionId, route, this.holderFor(sessionId, connection, isOwnersConnection))
      : this.conversationShellRoutes.clearMatching((holder) => scopeOfHolder(holder) === sessionId);
    if (!changed) return;
    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
  }

  // The "This session" rules a conversation holds.
  getUserOwnedSurfaceChoice(sessionId: string, surface: UserOwnedSurface, controller?: RemoteControllerAuthority): UserOwnedSurfaceChoice {
    return this.holdersFor(sessionId, controller).map((holder) => this.userOwnedSurfaceChoices.get(holder, surface)).find((choice) => choice !== "ask") ?? "ask";
  }

  setUserOwnedSurfaceChoice(sessionId: string, surface: UserOwnedSurface, choice: UserOwnedSurfaceChoice, connection?: RemoteControllerAuthority): void {
    this.userOwnedSurfaceChoices.set(this.holderFor(sessionId, connection), surface, choice);
  }

  clearUserOwnedSurfaceChoices(sessionId: string): boolean {
    return this.userOwnedSurfaceChoices.clearMatching((holder) => scopeOfHolder(holder) === sessionId);
  }

  listSessionRules(sessionId: string): readonly string[] {
    return (this.sessionRules.get(sessionId)?.rules ?? []).map((rule) => rule.pattern);
  }

  // A root closes its whole tree; a child closes only its own session choices.
  endSession(sessionId: string): boolean {
    const root = approvalConversationRoot(sessionId);
    const ended = (holder: string) => {
      const held = scopeOfHolder(holder);
      return held === sessionId || (root === sessionId && approvalConversationRoot(held) === root);
    };
    if (root === sessionId) this.judgeBreaker.forget(this.judgeBreakerSession(root));
    // A session of a template run counted on its own breaker (`judgeBreakerSession`); its count ends with it.
    this.judgeBreaker.forget(sessionId);
    let dropped = false;
    for (const held of this.sessionRules.keys()) if (ended(held)) dropped = this.sessionRules.delete(held) || dropped;
    for (const held of this.floorSessionGrants.keys()) if (ended(held)) dropped = this.floorSessionGrants.delete(held) || dropped;
    for (const held of this.shellConversationGrants.keys()) if (ended(held)) dropped = this.shellConversationGrants.delete(held) || dropped;
    this.forgetConnections(ended);
    const clearedSites = this.browserSites.clearMatching(ended);
    const clearedSurfaces = this.userOwnedSurfaceChoices.clearMatching(ended);
    const clearedRoutes = this.conversationShellRoutes.clearMatching(ended);
    if (dropped || clearedRoutes) {
      this.policyGeneration += 1;
      this.broadcastConfigChanged?.();
    }
    return dropped || clearedSurfaces || clearedSites || clearedRoutes;
  }

  // remove a rules-language rule from the user-global or a project scope.
  async removeRulePersist(
    rule: { pattern: string; action: PermissionRule["action"]; source?: string },
    scope: { kind: "user" } | { kind: "project"; projectCwd: string; storedFile?: string },
  ): Promise<void> {
    if (scope.kind === "project") {
      await this.projectRuleScopes.removeRule(scope.projectCwd, rule.pattern, rule.action, scope.storedFile);
      this.policyGeneration += 1;
      this.broadcastConfigChanged?.();
      this.revokeAllPluginAccess(`rule-removed:${rule.action}:${rule.pattern}`);
      return;
    }
    await this.removeRule(rule.pattern, rule.action, rule.source);
  }

  // load a project's rule file before a synchronous decision names it in `context.projectRulesCwd`. Idempotent; a corrupt file is recorded and every decision for that project fails closed to an ask.
  async ensureProjectRulesLoaded(projectCwd: string): Promise<void> {
    // Unread user rules refuse every call, so each call looks again: the next good read, or the file's removal, ends the refusal.
    if (this.rulesLoadError) await this.refreshUserRulesIfChanged();
    await this.projectRuleScopes.ensureLoaded(projectCwd);
  }

  // The `Network(<host>[:port])` rule that decides a sandboxed shell's or terminal's connection, from the user rules, the project's rules (a shell call with a project) and the conversation's "This session" rules, with the precedence of every rule kind: deny, then ask (no grant is consulted and the card asks), then allow. Undefined when no rule matches; the grant store and the card then decide. The network card's "Always deny" and its edited rules are stored as these rules (owner 2026-10-25). A corrupt project rules file throws, which the egress callback turns into an audited deny.
  // `scope` names where the deciding rule is stored, so the egress callback can hold an allow to the lifetimes the connection's identity may use.
  async networkRuleDecision(subject: NetworkRuleSubject): Promise<NetworkRuleDecision | undefined> {
    await this.refreshUserRulesIfChanged();
    if (subject.projectCwd !== undefined) await this.projectRuleScopes.ensureLoaded(subject.projectCwd);
    return this.matchLoadedNetworkRule(subject);
  }

  private matchLoadedNetworkRule(subject: NetworkRuleSubject): NetworkRuleDecision | undefined {
    const state = subject.projectCwd === undefined ? undefined : this.projectRuleScopes.stateFor(subject.projectCwd);
    if (state?.ok === false) throw state.error;
    const unattended = registeredUnattendedStageOf(subject.sessionId) !== undefined;
    const sessionRules = unattended ? [] : this.sessionRulesInScope(subject.sessionId);
    const matched: { deny?: { pattern: string; scope: NetworkRuleScope }; ask?: { pattern: string; scope: NetworkRuleScope }; allow?: { pattern: string; scope: NetworkRuleScope } } = {};
    const scoped: Array<[NetworkRuleScope, readonly PermissionRule[]]> = [["user", this.rules], ["project", state?.rules ?? []], ["session", sessionRules]];
    for (const [scope, rules] of scoped) {
      for (const rule of rules) {
        if (unattended && rule.action === "allow") continue;
        if (rule.source || storedRuleInvalidReason(rule) !== null || !isRuleSpecifier(rule.pattern)) continue;
        const spec = parseRuleSpecifier(rule.pattern);
        if (spec.kind !== "network" || !matchesWebFetchHost(spec, subject.host, subject.port)) continue;
        matched[rule.action] ??= { pattern: rule.pattern, scope };
      }
    }
    for (const decision of ["deny", "ask", "allow"] as const) {
      const found = matched[decision];
      if (found !== undefined) return { decision, ...found };
    }
    return undefined;
  }

  // Every actual connection has its own request; an enclosing shell's rule or grant is not network consent.
  async checkNetworkPermission(
    destination: NetworkPermissionDestination,
    context: PermissionCheckContext = {},
  ): Promise<NetworkPermissionEvaluation> {
    const subject = this.networkRuleSubject(destination, context);
    try {
      const rule = subject === undefined ? undefined : await this.networkRuleDecision(subject);
      return this.evaluateNetworkPermission(destination, context, subject, rule, undefined, true);
    } catch (error) {
      if (!(error instanceof PermissionRulesFileCorruptError)) throw error;
      return this.evaluateNetworkPermission(destination, context, subject, undefined, error, true);
    }
  }

  async ensurePermissionRulesLoaded(projectCwd: string): Promise<void> {
    await this.refreshUserRulesIfChanged();
    await this.ensureProjectRulesLoaded(projectCwd);
  }

  areLoadedPermissionRulesCurrent(projectCwd?: string): boolean {
    return this.loadedPermissionRuleVersions(projectCwd)?.every(isPersistedPolicyVersionCurrent) === true;
  }

  loadedPermissionRuleVersions(projectCwd?: string): readonly PersistedPolicyVersion[] | undefined {
    const user = this.userRulesVersion;
    if (!user) return undefined;
    if (projectCwd === undefined) return [user];
    const project = this.projectRuleScopes.policyVersionFor(projectCwd);
    return project === undefined ? undefined : [user, project];
  }

  // Re-evaluate the live scopes at the resolved connection boundary, without another wait.
  checkLoadedNetworkPermission(destination: NetworkPermissionDestination, context: PermissionCheckContext, previous?: PermissionCheckResult): NetworkPermissionEvaluation {
    const subject = this.networkRuleSubject(destination, context);
    if (subject !== undefined && !this.areLoadedPermissionRulesCurrent(subject.projectCwd)) {
      return this.evaluateNetworkPermission(destination, {
        ...context,
        admissionDenial: context.admissionDenial ?? STALE_PERMISSION_POLICY,
      }, subject, undefined, undefined, previous);
    }
    try {
      const rule = subject === undefined ? undefined : this.matchLoadedNetworkRule(subject);
      return this.evaluateNetworkPermission(destination, context, subject, rule, undefined, previous);
    } catch (error) {
      if (!(error instanceof PermissionRulesFileCorruptError)) throw error;
      return this.evaluateNetworkPermission(destination, context, subject, undefined, error, previous);
    }
  }

  private networkRuleSubject(destination: NetworkPermissionDestination, context: PermissionCheckContext): NetworkRuleSubject | undefined {
    const host = canonicalEgressHost(destination.host);
    if (host === undefined || !isValidEgressPort(destination.port)) return undefined;
    return { host, port: destination.port, sessionId: context.sessionId, projectCwd: context.projectRulesCwd };
  }

  private evaluateNetworkPermission(destination: NetworkPermissionDestination, context: PermissionCheckContext,
    subject: NetworkRuleSubject | undefined, matched: NetworkRuleDecision | undefined, rulesError?: PermissionRulesFileCorruptError, previous?: PermissionCheckResult): NetworkPermissionEvaluation;
  private evaluateNetworkPermission(destination: NetworkPermissionDestination, context: PermissionCheckContext,
    subject: NetworkRuleSubject | undefined, matched: NetworkRuleDecision | undefined, rulesError: PermissionRulesFileCorruptError | undefined, initial: true): NetworkPermissionEvaluation | Promise<NetworkPermissionEvaluation>;
  private evaluateNetworkPermission(
    destination: NetworkPermissionDestination,
    context: PermissionCheckContext,
    subject: NetworkRuleSubject | undefined,
    matched: NetworkRuleDecision | undefined,
    rulesError?: PermissionRulesFileCorruptError,
    initial?: true | PermissionCheckResult,
  ): NetworkPermissionEvaluation | Promise<NetworkPermissionEvaluation> {
    const exactDestination = Object.freeze({ host: subject?.host ?? canonicalEgressHost(destination.host) ?? destination.host, port: destination.port });
    const identity = canonicalStringify({ kind: "network", ...exactDestination, source: destination.source });
    let admissionDenial = context.admissionDenial;
    if (subject === undefined) admissionDenial ??= { code: "invalid-network-destination", reason: "Network destination is invalid" };
    if (rulesError) admissionDenial ??= { code: "policy-unreadable", reason: rulesError.message };
    const rule = matched?.decision !== "allow" || destination.network === "public" && destination.ruleScopes?.includes(matched.scope) ? matched : undefined;
    const unattended = registeredUnattendedStageOf(context.sessionId) !== undefined;
    const inputs: PermissionCheckContext = {
      headless: context.headless, start: context.start, ownAddress: context.ownAddress, approvalSurface: context.approvalSurface,
      sessionId: context.sessionId, projectRulesCwd: context.projectRulesCwd, permissionStoreError: context.permissionStoreError,
      remoteControllerAuthority: context.remoteControllerAuthority, exfiltration: context.exfiltration, paths: context.paths,
      // The hosts a stage names are confirmed by the person, whatever it read.
      floor: unattended && context.floor?.code === "other-principal" ? undefined : context.floor,
      manualRerun: context.manualRerun, admissionDenial, approvalCacheKey: identity,
      hostTerminalTurn: context.hostTerminalTurn, trustOrigin: context.trustOrigin,
      invocationSubject: { ...exactDestination, network: destination.network }, unattendedNetworkRule: rule,
      ...(unattended ? {
        unattendedNetwork: { ...exactDestination, sandboxed: destination.network === "public", connection: true },
        unattendedCallInput: exactDestination,
        unattendedNetworkRule: rule,
      } : {}),
    };
    const snapshot = (permission: PermissionCheckResult) => {
      if (permission.reasonCode === undefined) throw new Error("Network permission decision has no reason code");
      return { permission, identity, destination: exactDestination, reasonKey: permission.reasonCode, ...(rule ? { rule } : {}) };
    };
    const result = initial === true
      ? this.checkDetailed("sandbox_network", destination.source, "network", undefined, inputs, {})
      : this.checkDetailed("sandbox_network", destination.source, "network", undefined, inputs, { recheck: initial });
    return "pending" in result ? result.pending.then(snapshot) : snapshot(result);
  }

  // Re-check actual destinations at the host fetch boundary, including redirects.
  async checkNetworkRules(url: string, projectCwd: string, privateNetwork = false): Promise<ScopedRuleEvaluation & { answerEpochs: AnswerEpochs }> {
    await this.projectRuleScopes.ensureLoaded(projectCwd);
    const answerEpochs = answerEpochsOf(this);
    const rules = this.checkScopedRules({ kind: "webfetch", url, privateNetwork }, projectCwd);
    return { ...rules, answerEpochs };
  }

  // Read an already loaded scope; a generic tool allow is never a scoped grant.
  checkScopedRules(subject: ScopedRuleSubject, projectCwd: string): ScopedRuleEvaluation {
    const state = this.projectRuleScopes.stateFor(projectCwd);
    if (this.rulesLoadError || !state.ok) return { admissionDenial: "Permission rule store is unavailable" };
    return evaluateScopedRules(subject, state.projectRoot, this.rules, state.rules);
  }

  /** The saved file denies for one call, asked again at each call so that a new rule holds at once. Rules that cannot be read are an error, never no rules. */
  async savedFileDenies(projectCwd: string): Promise<SavedFileDenies | undefined> {
    await this.refreshUserRulesIfChanged();
    if (this.rulesLoadError !== undefined) throw this.rulesLoadError;
    await this.projectRuleScopes.ensureLoaded(projectCwd);
    const state = this.projectRuleScopes.stateFor(projectCwd);
    if (!state.ok) throw state.error;
    return savedFileDenies(state.projectRoot, this.rules, state.rules);
  }

  /** The saved file denies for a process that serves every project: those given, and those with rules of their own. Rules that cannot be read fail its start. */
  async savedFileDeniesOfProjects(known: readonly string[]): Promise<readonly SavedFileDenies[]> {
    await this.refreshUserRulesIfChanged();
    if (this.rulesLoadError !== undefined) throw this.rulesLoadError;
    const stored = await listStoredProjectRules(dirname(this.permissionsFilePath));
    if (stored.errors[0] !== undefined) throw new Error(`Permission rules could not be read: ${stored.errors[0].filePath}`);
    const roots = [...known, ...stored.files.map(file => file.projectRoot), ...this.projectRuleScopes.loaded().map(each => each.projectRoot)]
      .filter((root, index, all) => all.findIndex(other => projectRootEquals(other, root)) === index);
    const projects = await Promise.all(roots.map(root => this.savedFileDenies(root)));
    // Without a project there is nothing a relative rule could mean.
    const anywhere = this.rules.filter(rule => /^(?:Read|Edit)\((?:\/|[A-Za-z]:\/)/u.test(rule.pattern));
    return [savedFileDenies("/", anywhere), ...projects].filter(denies => denies !== undefined);
  }

  // the project scope's persisted rules (Settings list), or its load error.
  async listProjectRules(projectCwd: string): Promise<
    { ok: true; projectRoot: string; rules: readonly PermissionRule[] } | { ok: false; projectRoot: string; error: string }
  > {
    const state = await this.projectRuleScopes.reload(projectCwd);
    return state.ok ? state : { ok: false, projectRoot: state.projectRoot, error: state.error.message };
  }

  // All stored rule scopes, including projects not visited in this process.
  async listScopedRules(): Promise<{ rules: ScopedPermissionRule[]; errors: ScopedPermissionRuleError[] }> {
    const rules: ScopedPermissionRule[] = [];
    const errors: ScopedPermissionRuleError[] = [];
    try {
      for (const rule of await this.listPersistedRules()) rules.push(withInvalidReason({ ...rule, scope: "user" }));
    } catch (error) {
      console.error("[permission]", error);
      errors.push({ filePath: this.permissionsFilePath, errorCode: "rules-file-unavailable" });
    }
    try {
      const projects = await listStoredProjectRules(dirname(this.permissionsFilePath));
      errors.push(...projects.errors);
      for (const file of projects.files) {
        for (const rule of file.rules) {
          rules.push(withInvalidReason({ ...rule, scope: "project", projectCwd: file.projectRoot, storedFile: file.identity }));
        }
      }
    } catch (error) {
      console.error("[permission]", error);
      errors.push({ filePath: resolve(dirname(this.permissionsFilePath), "permissions", "project-rules"), errorCode: "rules-file-unavailable" });
    }
    return { rules, errors };
  }

  /** For a person: whose rules cannot be read, and the place that ends the refusals. */
  unreadableRulesNotice(projectCwd?: string): string | undefined {
    if (this.rulesLoadError) return t("be_permissionRules.userUnreadable");
    const state = projectCwd === undefined ? undefined : this.projectRuleScopes.stateFor(projectCwd);
    return state?.ok === false ? t("be_permissionRules.projectUnreadable", { project: basename(state.projectRoot) }) : undefined;
  }

  // the user-global Store A load error, if permissions.json is corrupt.
  getRulesLoadError(): string | undefined {
    return this.rulesLoadError?.message;
  }

  async removeRule(pattern: string, action: PermissionRule["action"], source?: string): Promise<void> {
    // Persist first; corruption or an I/O error must leave live authority intact.
    await this.updateRulesFile((file) => {
      file.rules = file.rules.filter(
        (r) => !(r.pattern === pattern && r.action === action && r.source === source),
      );
    });
    this.rules = this.rules.filter(
      (r) => !(r.pattern === pattern && r.action === action && r.source === source),
    );
    if (source === undefined) this.forgetUnpersisted({ pattern, action });
    if (action === "allow" && source === undefined) this.alwaysAllowed.delete(pattern);
    this.policyGeneration += 1;

    this.broadcastConfigChanged?.();
    // Rule removal is also a permission change. An allow removal narrows the policy (revoke); a deny removal widens it. In both cases outstanding bearers should re-resolve under the new policy rather than keep operating under the now-stale snapshot.
    this.revokeAllPluginAccess(`rule-removed:${action}:${pattern}`);
  }

  // The removal preview's count of the grants `prunePathGrantsUnderRoot` would prune now: the same file, the same predicate, nothing written.
  async countPathGrantsUnderRoot(
    root: string,
    options?: { preserveRoots?: readonly string[] },
  ): Promise<number> {
    const posixMatcher = process.platform !== "win32"
      ? withLocalityDecision(() => pathGrantRemovalMatcher(root, options?.preserveRoots)) : undefined;
    const file = await readPermissionsFile(this.permissionsFilePath);
    return withLocalityDecision(() => {
      const isUnderRoot = posixMatcher ?? pathGrantRemovalMatcher(root, options?.preserveRoots);
      return (file?.rules ?? []).filter((r) => r.action === "allow" && !r.source && isUnderRoot(r.pattern)).length;
    });
  }

  // Removing a root must also prune its inclusive single-path allow grants so re-add cannot revive revoked authority; preserve separately registered descendants, non-path allows and denies. Compare canonical and raw stored forms to cover symlinks/case without changing hot-path identity. Return redacted per-pattern audit provenance; only the count crosses IPC.
  async prunePathGrantsUnderRoot(
    root: string,
    options?: { preserveRoots?: readonly string[] },
  ): Promise<PrunedGrant[]> {
    // The persisted file is the SOT for path grants: addAlwaysAllowedPersist writes the allow rule to the file + the in-memory alwaysAllowed Map, but NOT to `this.rules` (that array is only hydrated from the file at boot via loadRulesFromFile). Scan the file, not `this.rules`, so a grant made this session is still pruned. Do the read + filter inside ONE updatePermissionsFile pass (atomic under the store lock) and collect the pruned grants so in-memory state (rules + alwaysAllowed) is reconciled and the caller can audit per-pattern tuples.
    const pruned: PrunedGrant[] = [];
    const posixMatcher = process.platform !== "win32"
      ? withLocalityDecision(() => pathGrantRemovalMatcher(root, options?.preserveRoots)) : undefined;
    const prunedPatterns = new Set<string>();
    await this.updateRulesFile((file) => withLocalityDecision(() => {
      const isUnderRoot = posixMatcher ?? pathGrantRemovalMatcher(root, options?.preserveRoots);
      file.rules = file.rules.filter((r) => {
        if (r.action === "allow" && !r.source && isUnderRoot(r.pattern)) {
          if (posixMatcher === undefined) prunedPatterns.add(r.pattern);
          pruned.push(describePrunedGrant(r.pattern, r.tier));
          return false;
        }
        return true;
      });
    }));
    // Reconcile by scope on every retry, not only by patterns removed in this disk pass. A prior attempt may have committed the file shrink and then thrown while broadcasting/revoking bearers; the retry must still remove stale live cache entries and re-run the revoke signal.
    if (posixMatcher !== undefined) {
      this.rules = this.rules.filter(
        (r) => !(r.action === "allow" && !r.source && posixMatcher(r.pattern)),
      );
      for (const pattern of [...this.alwaysAllowed.keys()]) {
        if (posixMatcher(pattern)) this.alwaysAllowed.delete(pattern);
      }
    } else {
      // Judge first, then change the live caches, so a failed judgment leaves both untouched.
      const { rules, revokedAllows } = withLocalityDecision(() => {
        const isUnderRoot = pathGrantRemovalMatcher(root, options?.preserveRoots);
        const shouldRevoke = (pattern: string): boolean => prunedPatterns.has(pattern) || isUnderRoot(pattern);
        return {
          rules: this.rules.filter((r) => !(r.action === "allow" && !r.source && shouldRevoke(r.pattern))),
          revokedAllows: [...this.alwaysAllowed.keys()].filter(shouldRevoke),
        };
      });
      this.rules = rules;
      for (const pattern of revokedAllows) this.alwaysAllowed.delete(pattern);
    }

    this.policyGeneration += 1;
    this.broadcastConfigChanged?.();
    // A revoke narrows policy — outstanding bearers must re-resolve under it.
    this.revokeAllPluginAccess(`root-removed-prune:${root}`);
    return pruned;
  }

  // Called during app boot. Merges permissions.json into memory. Missing file is a normal no-op.
  async loadRulesFromFile(): Promise<void> {
    const policyVersion = capturePersistedPolicyVersion(this.permissionsFilePath, { withheld: true });
    let file: Awaited<ReturnType<typeof readPermissionsFile>>;
    try {
      file = await readPermissionsFile(this.permissionsFilePath);
    } catch (error) {
      if (!(error instanceof PermissionRulesFileCorruptError)) throw error;
      // Boot continues so the user can fix the policy; admission denies until the unread rules can be loaded.
      console.error(`[permission] ${error.message}`);
      this.rulesLoadError = error;
      this.savedModeUnread = true;
      this.policyGeneration += 1;
      return;
    }
    this.policyGeneration += 1;
    this.userRulesVersion = loadedUserRulesVersion(policyVersion, file);
    this.persistedUserRules = file?.rules ?? [];
    this.rulesLoadError = undefined;
    if (!file) return;

    // Sync mode.
    if (file.mode) this.mode = file.mode;
    this.mergeFileRules(file);
    // Owner decision 2026-12-11 ("3개로 합치기"): a stored Allow writes mode now reads as Default. Store that once so the file
    // matches the mode in use. A refused or failing write leaves the file as it was; every later read migrates it the same way.
    if (permissionsFileModeMigrated(file)) {
      await this.updateRulesFile((stored) => { stored.mode = file.mode; }).catch((error: unknown) => {
        console.error(`[permission] could not store the migrated permission mode: ${(error as Error).message}`);
      });
    }
  }

  // Before a connection's asynchronous decision, reload the user rules when the file no longer matches the captured version (a hand
  // edit, or a completed home-content review). The reload replaces what the file supplied, so local and remote decide on the same
  // rules; a change after this point is caught by the final synchronous check. Concurrent connections share one reload.
  private async refreshUserRulesIfChanged(): Promise<void> {
    if (this.userRulesVersion !== undefined && isPersistedPolicyVersionCurrent(this.userRulesVersion)) return;
    this.userRulesRefresh ??= this.userRulesQueue(async () => {
      // Checked again under the queue: a writer that ran first may already have published the current version.
      if (this.userRulesVersion !== undefined && isPersistedPolicyVersionCurrent(this.userRulesVersion)) return;
      await this.reloadUserRules();
    }).finally(() => { this.userRulesRefresh = undefined; });
    await this.userRulesRefresh;
  }

  // The mode is not reloaded once it was read: a session-scoped mode deliberately differs from the file, and durable changes write both.
  private async reloadUserRules(): Promise<void> {
    // Reading the same rules again is no change of policy: a call decided by them still stands.
    const content = () => canonicalStringify({ rules: this.rules, allowed: [...this.alwaysAllowed], error: this.rulesLoadError?.message ?? null });
    const before = content();
    const policyVersion = capturePersistedPolicyVersion(this.permissionsFilePath, { withheld: true });
    let file: Awaited<ReturnType<typeof readPermissionsFile>>;
    try {
      file = await readPermissionsFile(this.permissionsFilePath);
    } catch (error) {
      if (!(error instanceof PermissionRulesFileCorruptError)) throw error;
      console.error(`[permission] ${error.message}`);
      this.rulesLoadError = error;
      this.userRulesVersion = undefined;
      if (content() !== before) this.policyGeneration += 1;
      return;
    }
    this.rules = this.baseRules.map((rule) => ({ ...rule }));
    this.alwaysAllowed.clear();
    if (file) this.mergeFileRules(file);
    if (this.savedModeUnread && file?.mode) this.setMode(file.mode);
    this.savedModeUnread = false;
    for (const rule of this.unpersistedRestrictions) {
      if (!this.rules.some((r) => sameRule(r, rule) && !r.source)) this.rules.unshift({ ...rule });
    }
    this.userRulesVersion = loadedUserRulesVersion(policyVersion, file);
    this.persistedUserRules = file?.rules ?? [];
    this.rulesLoadError = undefined;
    if (content() !== before) this.policyGeneration += 1;
  }

  private mergeFileRules(file: PermissionsFile): void {
    // Merge rules: add file rules after existing in-memory rules, deduplicated.
    for (const rule of file.rules) {
      const dup = this.rules.some(
        (r) => r.pattern === rule.pattern && r.action === rule.action && r.source === rule.source && r.shellRuleVersion === rule.shellRuleVersion,
      );
      if (!dup) {
        if (rule.action === "deny") {
          this.rules.unshift(rule); // deny has highest priority.
        } else {
          this.rules.push(rule);
          // Reflect allow rules in the alwaysAllowed Map as well, preserving tier. normalizeTier grandfathers a legacy/absent tier to write; maxTier keeps the highest tier if the pattern is hydrated more than once. Specifier rules match a subject, never a tool name or cache key.
          if (!rule.source && rule.action === "allow" && !isRuleSpecifier(rule.pattern)) {
            this.alwaysAllowed.set(
              rule.pattern,
              maxTier(this.alwaysAllowed.get(rule.pattern), normalizeTier(rule.tier)),
            );
          }
        }
      } else if (rule.action === "allow" && !rule.source && !isRuleSpecifier(rule.pattern)) {
        // On duplicate load, merge tiers from the existing Map and explicit file tier, never an untyped boot rule's implicit write default. Update both Map and surviving rule so explicit read grants cannot silently widen.
        const merged = maxTier(this.alwaysAllowed.get(rule.pattern), normalizeTier(rule.tier));
        this.alwaysAllowed.set(rule.pattern, merged);
        const surviving = this.rules.find(
          (r) => r.pattern === rule.pattern && r.action === "allow" && r.source === rule.source,
        );
        if (surviving) surviving.tier = merged;
      }
    }
  }

  // Return the rule list stored in permissions.json for the Settings UI. Missing file returns an empty array.
  async listPersistedRules(): Promise<PermissionRule[]> {
    const file = await readPermissionsFile(this.permissionsFilePath);
    return file?.rules ?? [];
  }

  // Persist mode to permissions.json before updating in-memory state. The caller appends the audit entry first, so if saving fails the runtime mode must not change either.
  async setModePersist(mode: ExecutionMode): Promise<void> {
    await this.updateRulesFile((file) => {
      file.mode = mode;
    });
    this.setMode(mode);
  }

  // Retain the version actually written, never adopt another writer's unseen rules.
  private async updateRulesFile(mutator: Parameters<typeof updatePermissionsFile>[1], authority?: ApprovalPersistenceGuard): Promise<void> {
    await this.userRulesQueue(() => this.updateRulesFileNow(mutator, authority));
  }

  private forgetUnpersisted(rule: Pick<PermissionRule, "pattern" | "action">): void {
    const index = this.unpersistedRestrictions.findIndex((r) => sameRule(r, rule));
    if (index >= 0) this.unpersistedRestrictions.splice(index, 1);
  }

  private async updateRulesFileNow(mutator: Parameters<typeof updatePermissionsFile>[1], authority?: ApprovalPersistenceGuard): Promise<void> {
    const previous = this.userRulesVersion;
    let written: PermissionsFile | undefined;
    let knownPolicy = false;
    await updatePermissionsFile(this.permissionsFilePath, async (file) => {
      knownPolicy = previous !== undefined && previous.withheld !== true && (
        previous.contentsDigest === sha256Hex(canonicalStringify(file)) ||
        (previous.contentsDigest === sha256Hex("null") && file.rules.length === 0)
      );
      await mutator(file);
      written = file;
    }, authority);
    this.persistedUserRules = knownPolicy && written !== undefined ? written.rules : [];
    this.userRulesVersion = knownPolicy && written !== undefined
      ? persistedPolicyVersionForContent(this.permissionsFilePath, `${JSON.stringify(written, null, 2)}\n`)
      : undefined;
  }

  // Decision

  // Staged non-user turn origins force foreground authority-bearing calls to ask despite memory, rules or auto mode. Use the shared staged-origin predicate so new origins cannot skip this gate; other calls follow the category matrix.
  checkDetailed(toolName: string, source: ToolSource, category: ToolCategory, overlay: string | null | undefined,
    context: PermissionCheckContext, initial: { recheck: PermissionCheckResult | undefined }): PermissionCheckResult;
  checkDetailed(toolName: string, source: ToolSource, category: ToolCategory, overlay: string | null | undefined,
    context: PermissionCheckContext, initial: { signal?: AbortSignal }): InitialPermission;
  checkDetailed(toolName: string, source: ToolSource, category: ToolCategory, overlay?: string | null, context?: PermissionCheckContext): PermissionCheckResult;
  checkDetailed(
    toolName: string,
    source: ToolSource,
    category: ToolCategory,
    overlayTriggerOrigin?: string | null,
    context: PermissionCheckContext = {},
    initial?: { signal?: AbortSignal } | { recheck: PermissionCheckResult | undefined },
  ): InitialPermission {
    // A locality decision is synchronous. Seal the observations inside it and
    // let the caller await the one native reply only after leaving the scope.
    return withLocalityDecision(() => {
      const stage = this.evaluatePermission(toolName, source, category, overlayTriggerOrigin, context);
      const { pipelineRequest: request, hostTerminalContext, reportDenial, onIssue } = stage;
      const owner = windowsQueryCore();
      if (owner && initial && !("recheck" in initial)) {
        const issued = { request, hostTerminalContext, policyEpoch: this.requestPolicyEpoch(request),
          chatRuntimeGeneration: this.chatRuntimeReviewerGeneration };
        return { pending: this.resolveOwnedPolicy(owner, issued, request, undefined, initial?.signal, stage) };
      }
      const previous = initial && "recheck" in initial ? initial.recheck : undefined;
      const result = owner || previous && this.nativeStages.has(previous)
        ? this.revalidateNative(previous, request, hostTerminalContext, reportDenial)
        : this.issueDecision(request, hostTerminalContext, decidePermission(request), reportDenial);
      onIssue?.(result);
      return result;
    });
  }

  private hostTerminalEvidence(context: HostTerminalPermissionContext, admissionDenial: PermissionDecisionRequest["admissionDenial"], floor: PermissionDecisionRequest["floor"]): Pick<PermissionDecisionRequest, "admissionDenial" | "floor"> {
    if (!isRemoteControllerBoundToSession(context.remoteControllerAuthority, context.sessionId)) {
      admissionDenial ??= { code: "remote-controller-unbound", reason: "Remote controller authentication or session binding is unavailable." };
    }
    if (context.hostTerminalTurn) {
      const scope = context.hostTerminalTurn;
      if (nobodyToAsk(context)) {
        admissionDenial ??= { code: "host-terminal-turn", reason: NO_APPROVER_MESSAGE };
      } else {
        const hostTurn = currentHostTerminalTurn(scope.sessionId);
        const externalContent = hostTurn?.externalContentSeen() === true;
        const trusted = context.trustOrigin !== undefined && isUntaintedToolTrustOrigin(context.trustOrigin)
          || context.trustOrigin === "file-content" && externalContent;
        if (!trusted || !hostTurn || hostTurn.turnId !== scope.turnId || context.sessionId !== scope.sessionId || hostTurn.otherPrincipalGuidance()) {
          admissionDenial ??= { code: "host-terminal-turn", reason: "Host terminal typing is available only to the user's own turn in its pane chat" };
        }
        if (externalContent && (floor === undefined || floor.code === "sandbox-unavailable")) {
          floor = { code: "other-principal", reason: "Host terminal command after external content in this turn; saved rules do not apply" };
        }
      }
    }
    return { admissionDenial, floor };
  }

  private refusedPolicy(request: PermissionDecisionRequest, context?: HostTerminalPermissionContext, reportDenial = true) {
    const refused = Object.freeze({ ...request, admissionDenial: request.admissionDenial ?? STALE_PERMISSION_POLICY });
    return this.issueDecision(refused, context, policyDecision(refused, "admission-denied"), reportDenial);
  }

  // This boundary must stay synchronous with the actual effect. Compare the
  // freshly observed inputs against the core's exact action, never a tool key.
  private revalidateNative(previous: PermissionCheckResult | undefined, request: PermissionDecisionRequest,
      context?: HostTerminalPermissionContext, reportDenial = true): PermissionCheckResult {
    const stage = previous && this.nativeStages.get(previous);
    if (!stage || !currentNativePolicy(stage.native) ||
        stage.request.unattended !== request.unattended ||
        stage.contextEpoch !== (request.unattended ? this.requestPolicyEpoch(request) : this.getPolicyContextEpoch())) {
      return this.refusedPolicy(request, context, reportDenial);
    }
    const manual = !!request.manualRerun && !stage.request.manualRerun;
    const base = manual ? { ...request, manualRerun: stage.request.manualRerun } : request;
    if (policyEvidence(base, true) !== stage.native.facts || canonicalStringify(base) !== canonicalStringify(stage.request)) {
      return this.refusedPolicy(request, context, reportDenial);
    }
    const native = manual ? { ...stage.native, facts: policyEvidence(request, true), code: stage.native.manual } : stage.native;
    return this.issueDecision(request, context, policyDecision(request, native.code), reportDenial, native);
  }

  private pipelineResult(evidence: PermissionDecisionRequest, context?: HostTerminalPermissionContext, reportDenial = true): PermissionCheckResult {
    const { request, hostTerminalContext } = this.preparePipeline(evidence, context);
    if (windowsQueryCore()) return this.refusedPolicy(request, hostTerminalContext, reportDenial);
    return this.issueDecision(request, hostTerminalContext, decidePermission(request), reportDenial);
  }

  private preparePipeline(evidence: PermissionDecisionRequest, context?: HostTerminalPermissionContext) {
    const liveUnattended = unattendedStageOf(evidence.sessionId);
    const unattended = evidence.unattended ?? registeredUnattendedStageOf(evidence.sessionId);
    if (unattended || turnExtensionPolicyContext.getStore()?.unattendedStage === true) {
      const { deny, ask } = evidence.rules ?? {};
      // Only native shell and project-edit work in an unattended stage follow the user's mode; the stage envelope decides the rest
      // (unattendedLaneDecidesMode), so their mode is the tightest one.
      const usesChatMode = unattended && !unattendedLaneDecidesMode({ ...evidence, unattended });
      evidence = { ...evidence, mode: usesChatMode ? evidence.mode : "strict", headless: true, rules: { deny, ask } };
      if (context) context = { ...context, headless: true, approvalSurface: "unavailable" };
    }
    if (unattended) {
      const { source, name } = evidence.tool;
      const collection = source === "builtin" ? "tools" : source === "mcp" ? "mcpReadOnlyTools" : "pluginGenerationTools";
      // The proof-free route keeps fixed-category local reads plus the tree's named report tool (matched by identity).
      const currentEffect = unattended.readOnly && (source !== "builtin"
        || !(this.unattendedEffects?.isFixedLocalRead?.(name) || isStageReportFailureTool(evidence.tool)))
        ? "unknown" : this.unattendedEffects?.effectOf({ collection, name }) ?? "unknown";
      evidence = {
        ...evidence, unattended,
        unattendedEffect: evidence.unattendedEffect === undefined || evidence.unattendedEffect === "safe"
          ? currentEffect : evidence.unattendedEffect,
        ...(liveUnattended !== unattended ? { admissionDenial: { code: "unattended-session-ended", reason: "The unattended session ended." } } : {}),
      };
    }
    const hostTerminalContext = context?.agentBrowser || context?.hostTerminalTurn || context?.userOwnedBrowser || context?.remoteControllerAuthority ? Object.freeze({
      agentBrowser: context.agentBrowser,
      ...(context.hostTerminalTurn ? { hostTerminalTurn: Object.freeze({ ...context.hostTerminalTurn }) } : {}), userOwnedBrowser: context.userOwnedBrowser,
      trustOrigin: context.trustOrigin, sessionId: context.sessionId,
      remoteControllerAuthority: context.remoteControllerAuthority, headless: context.headless, approvalSurface: context.approvalSurface,
    }) : undefined;
    let { admissionDenial, floor } = hostTerminalContext ? this.hostTerminalEvidence(hostTerminalContext, evidence.admissionDenial, evidence.floor) : evidence;
    const approvalGeneration = evidence.fileWrite?.headlessEdit?.approvalGeneration;
    if (approvalGeneration !== undefined && approvalGeneration !== getUserApprovalGeneration()) admissionDenial ??= stalePermissionPolicy(["saved approvals"]);
    const browser = hostTerminalContext?.userOwnedBrowser;
    if (browser && (!isIssuedUserOwnedBrowserScope(browser) || browser.tabOpener !== "user" || typeof browser.tabId !== "string" || !Number.isInteger(browser.documentId) || !Number.isInteger(browser.controlGeneration))) {
      admissionDenial ??= { code: "invalid-browser-scope", reason: "The browser target is invalid or changed; nothing was done." };
    }
    const surface: UserOwnedSurface | undefined = hostTerminalContext?.hostTerminalTurn ? "host-terminal" : browser && isIssuedUserOwnedBrowserScope(browser) && browser.tabOpener === "user" ? "browser" : undefined;
    if (surface && !evidence.sessionId?.trim()) admissionDenial ??= { code: "user-owned-session", reason: NO_APPROVER_MESSAGE };
    const permissionStoreError = this.refreshPermissionStoreError();
    const { automationPause: _previousPause, floorSessionEligible: _eligible, competingFloor: _competing, ...currentEvidence } = evidence;
    // Sandbox-unavailable metadata describes only that floor; a promotion to another floor (other-principal) drops it.
    const sandboxFloor = floor?.code === "sandbox-unavailable";
    const pause = this.getAutomatedApprovalPauseReason(evidence.sessionId);
    const request: PermissionDecisionRequest = Object.freeze({ ...currentEvidence,
      ...(hostTerminalContext?.agentBrowser ? { agentBrowser: true as const } : {}),
      ...(surface ? { userOwnedSurface: Object.freeze({ kind: surface,
        // A scheduled wake turn does not inherit the conversation's shared choice; it asks, the default.
        choice: unattended || sessionAuthorityWithheld(evidence.sessionId, evidence.sessionId === undefined ? undefined : approvalConversationRoot(evidence.sessionId))
          ? "ask" : this.getUserOwnedSurfaceChoice(evidence.sessionId ?? "", surface, hostTerminalContext?.remoteControllerAuthority) }) } : {}),
      ...(permissionStoreError ? { admissionDenial: Object.freeze({ code: "policy-unreadable", reason: permissionStoreError }) } : {}),
      ...(pause ? { automationPause: Object.freeze({ kind: pause, reason: "Automated approval is paused for this turn; human approval is required." }) } : {}),
      tool: Object.freeze({ ...evidence.tool }),
      ...(evidence.paths ? { paths: Object.freeze(evidence.paths.map((path) => Object.freeze({ ...path }))) } : {}),
      ...(evidence.rules ? { rules: Object.freeze({ ...evidence.rules }) } : {}),
      ...(floor ? { floor: Object.freeze({ ...floor }) } : {}),
      ...(sandboxFloor && evidence.competingFloor ? { competingFloor: Object.freeze({ ...evidence.competingFloor }) } : {}),
      ...(sandboxFloor && evidence.floorSessionEligible && !evidence.competingFloor ? { floorSessionEligible: true as const } : {}),
      ...(evidence.exfiltration ? { exfiltration: Object.freeze({ ...evidence.exfiltration }) } : {}),
      ...(admissionDenial ? { admissionDenial: Object.freeze({ ...admissionDenial }) } : {}),
      ...(evidence.shell ? { shell: Object.freeze({ ...evidence.shell }) } : {}),
      ...(evidence.fileWrite ? { fileWrite: Object.freeze({ ...evidence.fileWrite,
        ...(evidence.fileWrite.headlessEdit ? { headlessEdit: Object.freeze({ ...evidence.fileWrite.headlessEdit }) } : {}),
      }) } : {}),
      ...(evidence.pathFacts ? { pathFacts: Object.freeze({ ...evidence.pathFacts }) } : {}),
      ...(evidence.reviewer ? { reviewer: Object.freeze({ ...evidence.reviewer }) } : {}),
    });
    return { request, hostTerminalContext };
  }

  private issueDecision(request: PermissionDecisionRequest, hostTerminalContext: HostTerminalPermissionContext | undefined,
      decision: PermissionPipelineDecision, reportDenial = true, native?: IssuedPipelineRequest["native"]): PermissionCheckResult {
    const { unattended } = request;
    if (reportDenial && unattended && request.sessionId !== undefined && decision.outcome === "deny" && !decision.reviewRequired) {
      reportUnattendedDenial({
        sessionId: request.sessionId, code: decision.reasonCode,
        call: { toolName: request.tool.name, source: request.tool.source, inputSummary: request.unattendedInputSummary ?? "" },
      });
    }
    const result: PermissionCheckResult = {
      // Nobody able to answer is the host's refusal, not a policy that forbids the action.
      provenance: (decision.reasonCode === "no-approver" || decision.reasonCode === "rule-ask-no-approver") ? HOST_PROVENANCE : RULE_PROVENANCE,
      decision: decision.outcome === "sandbox-auto" ? "allow" : decision.outcome === "ask-forced" ? "ask" : decision.outcome,
      reason: decision.reason,
      reasonCode: decision.reasonCode,
      pipelineRequest: request,
      ...(decision.requiresCodeCheckpoint ? { requiresCodeCheckpoint: true as const } : {}),
      ...(decision.outcome === "ask-forced" || (request.manualRerun || request.agentBrowser && request.exfiltration !== undefined) && decision.outcome === "ask" ? { forceModal: true } : {}),
      ...(decision.reviewRequired ? { reviewer: { route: request.headless ? "headless" as const : "foreground-auto" as const } } : {}),
    };
    // Both identities of one moment, from one reading of the settings.
    const policy = this.refreshedPolicy();
    const policyEpoch = requestPolicyIdentity(policy, request);
    const policyContextEpoch = unattended ? policyEpoch : policyContextIdentity(policy);
    const kind = request.tool.kind;
    const category = kind === "file-write" ? "write" : kind === "mcp" ? "network" : kind;
    const followsChat = (decision.reviewRequired || request.reviewer !== undefined) &&
      this.reviewFollowsChat(category, request.userOwnedSurface?.choice === "auto");
    if (native) {
      this.nativeStages.set(result, { request, native, contextEpoch: policyContextEpoch });
      recordPolicyExplanation(request, decision.reason, native.attended);
    }
    this.pipelineRequests.set(result, { request, policyEpoch, policyContextEpoch,
      ...(native ? { native } : {}),
      ...(decision.reviewRequired ? { pendingReview: true as const } : {}),
      ...(followsChat ? { chatRuntimeGeneration: this.chatRuntimeReviewerGeneration } : {}), ...(hostTerminalContext ? { hostTerminalContext } : {}) });
    return result;
  }

  // `acrossMemoryRuleChanges`: for a card a person answers or is about to (pending-answer-policy.ts). Steps that only added or dropped
  // a memory-only allow rule since the request was issued do not make it stale; every other change still does. Never passed for a
  // call no person answers: an allow a run's rule gave must not be re-read after the run ended.
  recheckPermission(result: PermissionCheckResult, options?: { acrossMemoryRuleChanges: true }): PermissionCheckResult {
    const issued = this.pipelineRequests.get(result);
    if (!issued) throw new JudgeContractError("Permission recheck requires an issued pipeline request");
    this.pipelineRequests.delete(result);
    let stale = (issued.chatRuntimeGeneration !== undefined && issued.chatRuntimeGeneration !== this.chatRuntimeReviewerGeneration)
      || (issued.policyEpoch !== this.requestPolicyEpoch(issued.request)
        && !(!issued.request.unattended && options?.acrossMemoryRuleChanges === true && issued.policyContextEpoch === this.getPolicyContextEpoch()));
    let refreshed: PermissionCheckResult;
    if (issued.native) {
      // Consume this exact issuance. Reobserve the live stage, roots, surface
      // and pause instead of asking a second policy engine about the same call.
      const { facts, code } = issued.native;
      const { request, hostTerminalContext } = this.preparePipeline(issued.request, issued.hostTerminalContext);
      stale ||= !currentNativePolicy(issued.native) || issued.request.unattended !== request.unattended ||
        facts !== policyEvidence(request, true);
      if (stale) {
        const refused = Object.freeze({ ...request, admissionDenial: stalePermissionPolicy([...this.changedSince(issued), ...changedFacts(facts, policyEvidence(request, true))]) });
        refreshed = this.issueDecision(refused, hostTerminalContext, policyDecision(refused, "admission-denied"));
      } else {
        refreshed = this.issueDecision(request, hostTerminalContext, policyDecision(request, code), true, issued.native);
      }
    } else {
      refreshed = this.pipelineResult({ ...issued.request,
        ...(stale ? { admissionDenial: stalePermissionPolicy(this.changedSince(issued)) } : {}),
      }, issued.hostTerminalContext);
    }
    const shellRule = issuedShellAllowRuleDecisions.get(result);
    issuedShellAllowRuleDecisions.delete(result);
    const floorSession = issuedFloorSessionDecisions.get(result);
    issuedFloorSessionDecisions.delete(result);
    if (!stale) {
      if (result.reviewer) refreshed.reviewer = result.reviewer;
      if (result.denyReasons) refreshed.denyReasons = result.denyReasons;
      if (shellRule && refreshed.decision === "allow" && refreshed.reasonCode === result.reasonCode) {
        issuedShellAllowRuleDecisions.set(refreshed, shellRule);
      }
      if (floorSession && refreshed.decision === "allow" && refreshed.reasonCode === result.reasonCode) {
        issuedFloorSessionDecisions.set(refreshed, floorSession);
      }
    }
    return refreshed;
  }

  resolveReviewedPermission(result: PermissionCheckResult, review: ReviewerDispatchResult, options: { signal?: AbortSignal }): PermissionCheckResult | Promise<PermissionCheckResult>;
  resolveReviewedPermission(result: PermissionCheckResult, review: ReviewerDispatchResult): PermissionCheckResult;
  resolveReviewedPermission(result: PermissionCheckResult, review: ReviewerDispatchResult, options?: { signal?: AbortSignal }): PermissionCheckResult | Promise<PermissionCheckResult> {
    const issued = this.pipelineRequests.get(result);
    if (!issued || !result.reviewer) throw new Error("Permission review requires an issued pipeline request");
    const judge = review.judge;
    if (!judge || typeof judge !== "object" || typeof judge.judged !== "boolean" ||
        (judge.judged ?
          !["allow", "ask", "deny"].includes(judge.decision) ||
          !["active", "shadow"].includes(judge.mode) || typeof judge.applied !== "boolean" ||
          !["judge", "hook", "fallback", "breaker"].includes(judge.source) ||
          typeof judge.rationale !== "string" || typeof judge.breakerTripped !== "boolean" ||
          judge.fallback !== undefined && !["timeout", "error", "unparseable", "unavailable"].includes(judge.fallback) ||
          judge.pause !== undefined && judge.pause !== "consecutive" && judge.pause !== "total"
        : !["judge-off", "rule-decided", "strict-mode", "capability-grant", "category-not-judged", "category-disabled", "breaker-open"].includes(judge.skip))) {
      throw new JudgeContractError("Permission review requires valid judge evidence");
    }
    this.pipelineRequests.delete(result);
    const stale = issued.policyEpoch !== this.requestPolicyEpoch(issued.request)
      || (issued.chatRuntimeGeneration !== undefined && issued.chatRuntimeGeneration !== this.chatRuntimeReviewerGeneration);
    const failed = stale || !isReviewerAutoDecisionOutcome(review.outcome) || judge.judged && judge.fallback !== undefined ||
      issued.request.unattended !== undefined && (!judge.judged || judge.mode !== "active" || !judge.applied);
    const level = judge.judged && judge.decision !== "allow" ? "high" : review.verdict.level;
    const evidence: PermissionDecisionRequest = { ...issued.request, ...(stale ? { admissionDenial: { code: "policy-changed", reason: "Permission policy changed during review." } } : {}), reviewer: {
      level, status: failed ? "error" : "success",
      breakerOpen: judge.judged && judge.pause !== undefined,
    } };
    const reviewer = { route: result.reviewer.route, ...(review.requestId === undefined ? {} : { requestId: review.requestId }), verdict: review.verdict, outcome: review.outcome,
      ...(review.approvalBasis ? { approvalBasis: review.approvalBasis } : {}) };
    const owner = windowsQueryCore();
    if (issued.native && !currentNativePolicy(issued.native)) return this.refusedPolicy(evidence, issued.hostTerminalContext);
    if (owner) {
      if (!options || !issued.pendingReview) throw new JudgeContractError("The selected owner requires an asynchronous pending review");
      return this.resolveOwnedPolicy(owner, issued, evidence, reviewer, options.signal);
    }
    const resolved = this.pipelineResult(evidence, issued.hostTerminalContext);
    resolved.reviewer = reviewer;
    return resolved;
  }

  private async resolveOwnedPolicy(owner: WindowsQueryCore, issued: Omit<IssuedPipelineRequest, "policyContextEpoch">,
      evidence: PermissionDecisionRequest, reviewer: PermissionCheckResult["reviewer"], signal?: AbortSignal, stage?: PreparedPermission): Promise<PermissionCheckResult> {
    const refuse = (denial: { code: string; reason: string }) => {
      const request = Object.freeze({ ...evidence, admissionDenial: Object.freeze(denial) });
      return this.issueDecision(request, issued.hostTerminalContext, policyDecision(request, "admission-denied"), stage?.reportDenial);
    };
    const approvalGeneration = getUserApprovalGeneration();
    const epoch = owner.profileEpoch;
    if (epoch === undefined) return refuse(STALE_PERMISSION_POLICY);
    const current = () => !signal?.aborted && currentNativePolicy({ owner, epoch }) &&
      issued.policyEpoch === this.requestPolicyEpoch(issued.request) && approvalGeneration === getUserApprovalGeneration() &&
      (issued.chatRuntimeGeneration === undefined || issued.chatRuntimeGeneration === this.chatRuntimeReviewerGeneration);
    const changed = () => [...this.changedSince(issued), ...(approvalGeneration === getUserApprovalGeneration() ? [] : ["saved approvals"])];
    if (!current()) return refuse(evidence.admissionDenial ?? stalePermissionPolicy(changed()));
    try {
      const prepared = stage?.pipelineRequest ?? this.preparePipeline(evidence, issued.hostTerminalContext).request;
      const facts = policyEvidence(prepared, true);
      const reply = await owner.decidePolicy(facts);
      if (reply === "invalid-evidence") {
        return refuse({ code: "policy-unavailable", reason: "The Windows core rejected the permission request format. Check that Ave and its core are from the same build. Nothing ran." });
      }
      const codes = reply.split(",");
      if (codes.length !== 5) throw new Error("Missing core policy projections");
      const [code, remembered, manual, effect, attended] = codes as [string, string, string, string, string];

      // No replay. Reobserve mutable admission, turn, surface and pause state,
      // then publish against the same epoch without another asynchronous gap.
      const { request, hostTerminalContext } = this.preparePipeline(evidence, issued.hostTerminalContext);
      if (!current() || request.unattended !== prepared.unattended || facts !== policyEvidence(request, true)) {
        return refuse(stalePermissionPolicy([...changed(), ...changedFacts(facts, policyEvidence(request, true))]));
      }
      const decision = policyDecision(request, code);
      const resolved = this.issueDecision(request, hostTerminalContext, decision, stage?.reportDenial, { owner, epoch, facts, code, remembered, manual, effect, attended });
      if (reviewer) resolved.reviewer = reviewer;
      const onIssue = stage?.onIssue;
      if (onIssue) withLocalityDecision(() => onIssue(resolved));
      return resolved;
    } catch {
      return refuse({ code: "policy-unavailable", reason: "Permission review could not be confirmed. Nothing was done." });
    }
  }

  ordinaryEffectDecision(result: PermissionCheckResult): PermissionPipelineDecision | undefined {
    const issued = this.pipelineRequests.get(result);
    const request = issued?.request ?? result.pipelineRequest;
    if (!request || request.unattended) return undefined;
    if (issued?.native) {
      const { native } = issued;
      if (!currentNativePolicy(native) || issued.policyEpoch !== this.requestPolicyEpoch(request)) return undefined;
      return policyDecision(request, native.effect);
    }
    if (windowsQueryCore()) return undefined;
    const { floor: _floor, floorSessionEligible: _eligible, ...unfloored } = request;
    return decidePermission({ ...unfloored, mode: request.mode === "auto" ? "strict" : request.mode });
  }

  resolveRememberedPermission(result: PermissionCheckResult, rememberedReason: string): PermissionCheckResult {
    const issued = this.pipelineRequests.get(result);
    if (!issued) throw new Error("Permission memory requires an issued pipeline request");
    const stale = issued.policyEpoch !== this.requestPolicyEpoch(issued.request);
    const evidence = { ...issued.request,
      ...(stale ? { admissionDenial: { code: "policy-changed", reason: "Permission policy changed during approval lookup." } } : {}),
      rules: { ...issued.request.rules, remembered: rememberedReason },
    };
    if (!windowsQueryCore() && !issued.native) return this.pipelineResult(evidence, issued.hostTerminalContext);
    const { request, hostTerminalContext } = this.preparePipeline(evidence, issued.hostTerminalContext);
    const receipt = issued.native;
    if (!receipt || stale || !currentNativePolicy(receipt) ||
        request.unattended !== issued.request.unattended ||
        policyEvidence({ ...request, rules: issued.request.rules }, true) !== receipt.facts) {
      return this.refusedPolicy(request, hostTerminalContext);
    }
    const native = { ...receipt, code: receipt.remembered, facts: policyEvidence(request, true) };
    return this.issueDecision(request, hostTerminalContext, policyDecision(request, native.code), true, native);
  }

  // One evaluation is one locality decision: its path judgments share drive answers, and the next evaluation reads them again.
  private capturePermission(evidence: PermissionDecisionRequest, context: PermissionCheckContext): PreparedPermission {
    const { request, hostTerminalContext } = this.preparePipeline(evidence, context);
    return { pipelineRequest: request, hostTerminalContext, reportDenial: context.reportUnattendedDenials };
  }

  private evaluatePermission(
    toolName: string,
    source: ToolSource,
    category: ToolCategory,
    overlayTriggerOrigin: string | null | undefined,
    context: PermissionCheckContext,
  ): PreparedPermission {
    // The task of a schedule that no window showed at the start is decided as with nobody there. A window that shows the chat by now takes the
    // card for what would be refused, and for a review that needs a person.
    if (beganUnseen(context.start) && !nobodyToAsk(context) && !context.ownAddress) {
      const unseen = this.evaluatePermission(toolName, source, category, overlayTriggerOrigin, { ...context, headless: true, reportUnattendedDenials: false });
      const decision = decidePermission(unseen.pipelineRequest);
      if (decision.reviewRequired) return this.capturePermission({ ...unseen.pipelineRequest, headless: false }, context);
      if (["allow", "sandbox-auto"].includes(decision.outcome)) return unseen;
      // The floor of file reads is no card in Allow, so it does not stand for this one.
      const floor = context.floor?.fromFileReads ? undefined : context.floor;
      context = { ...context, floor: floor ?? { code: "other-principal", reason: "No window showed this chat when the schedule started." } };
    }
    // Rule "Reading in Allow mode": what the turn read itself asks and refuses nothing there. Dropped before the other floors are found, so each
    // of them still applies. In a template stage only native shells and the file tools follow the chat mode.
    if (context.floor?.fromFileReads && this.modeFor(context) === "allow" && (!registeredUnattendedStageOf(context.sessionId)
      || isNativeShellRequest({ kind: category, name: toolName, source }) || isProjectFileEdit({ name: toolName, source })
      || source === "builtin" && (category === "read" || category === "write" && context.fileWritePolicy !== undefined))) {
      context = { ...context, floor: undefined };
    }
    return withLocalityDecision(() => {
      if (context.floor?.code === "other-principal" && source === "builtin") {
        const rows = this.rowsAfterContent(category, context).filter(([turn]) => turn);
        const before = rows.length > 0 ? this.evaluatePermissionInDecision(toolName, source, category, overlayTriggerOrigin, { ...context, floor: undefined, floorSetAside: true, reportUnattendedDenials: false }) : undefined;
        const request = before?.pipelineRequest;
        if (before && request && rows.some(([, goesOn]) => goesOn(request))) return before;
        if (request?.shell?.buildRefused) context = { ...context, buildRefused: request.shell.buildRefused };
        // Outside the project the floor stays, so the person answers and no reviewer; the card may be answered for the conversation.
        if (category === "write" && context.fileWritePolicy?.insideProject === false && onlyFileReads(context.content) && context.conversationAnswers !== undefined
          && this.asksOnlyAfterReading(request, context)) context = { ...context, conversationOffered: true };
      }
      return this.evaluatePermissionInDecision(toolName, source, category, overlayTriggerOrigin, context);
    });
  }

  /** The one table of what goes on after content from outside. Each row: the turn it is for, and what the call must be without the floor of that
   * content. It then takes the answer it had before. Any other call asks a person once, and is refused with nobody there. File reads have their own fact, `taintedProjectRead`. */
  private rowsAfterContent(category: ToolCategory, context: PermissionCheckContext): readonly (readonly [turn: boolean, goesOn: (request: PermissionDecisionRequest) => boolean])[] {
    const { content, conversationAnswers, sessionId } = context;
    const persons = readInPersonsTurn(content), stage = registeredUnattendedStageOf(sessionId) !== undefined;
    // A run without the answers of its chat reads and changes files only as the task of a schedule or as a template stage (owner decision 2027-01-01).
    const fileWork = onlyReadContent(content) && (turnExtensionPolicyContext.getStore()?.withholdSessionAuthority !== true || content?.speaks === "schedule" || stage);
    const searches = (request: PermissionDecisionRequest) => !onlyFileReads(content) && this.searchesUnnamedFiles(request, context);
    if (category === "shell") return [
      // Allowed for this conversation.
      [conversationAnswers !== undefined && context.trustOrigin === "file-content", (request) => request.shellConversationGranted === true],
      // Project work.
      [persons || context.start?.commandLineAllow === true || onlyReadContent(content) && scheduleFilesMembership(context) !== undefined, (request) => request.shell?.projectWork === true && !searches(request) && this.runsAfterOutsideContent(request, context)],
      // Work after reading.
      [onlyFileReads(content), (request) => this.isWorkAfterReading(request, category, context)],
      // Everyday git work that nobody watches: only the run with Allow on the command line (rule "Nobody there").
      [this.isUnattendedCommandLineRun(context), (request) => context.unattendedGit?.line !== undefined && this.runsAfterOutsideContent(request, context)],
      // Reading the project, or only making folders in it.
      [fileWork, (request) => !searches(request) && this.isIsolatedProjectRead(request, context)],
    ];
    if (category === "write") return [
      // Work after reading, and a folder or file allowed for this conversation.
      [onlyFileReads(content) || context.fileWritePolicy?.directoryApproved === true && conversationAnswers !== undefined && context.trustOrigin !== "agent-message",
        (request) => this.isWorkAfterReading(request, category, context)],
      // In Allow, a change in the project that can be restored (owner answers 2027-01-01).
      [fileWork && context.fileWritePolicy !== undefined && this.modeFor(context) === "allow"
        && (persons || stage || nobodyToAsk(context) && sessionId !== undefined && approvalConversationRoot(sessionId) === sessionId), (request) => this.isRestorableProjectEdit(request, context)],
      // The files switch of a schedule, whatever the run read (owner decision 2027-01-01).
      [onlyReadContent(content) && scheduleFilesMembership(context) !== undefined,
        (request) => request.fileWrite?.headlessEdit?.restorable === true && this.isRestorableProjectEdit(request, context)],
    ];
    return [];
  }

  /** The one turn that the owner started on the command line with Allow, with nobody here to answer; not a sub-agent, routine, template stage or remote controller in it. */
  private isUnattendedCommandLineRun(context: PermissionCheckContext): boolean {
    return context.start?.commandLineAllow === true && nobodyToAsk(context)
      && this.modeFor(context) === "allow" && context.remoteControllerAuthority === undefined && turnExtensionPolicyContext.getStore()?.withholdSessionAuthority !== true
      && context.sessionId !== undefined && registeredUnattendedStageOf(context.sessionId) === undefined && approvalConversationRoot(context.sessionId) === context.sessionId;
  }

  /** The change runs without the floor of what was read, stays in the project folders, can be undone, and copies no secret or protected file. */
  private isRestorableProjectEdit(request: PermissionDecisionRequest, context: PermissionCheckContext): boolean {
    const decision = decidePermission(request);
    return decision.outcome === "allow" && decision.requiresCodeCheckpoint === true && request.fileWrite?.insideProject === true && !request.secretRead
      && this.namesNoSecret(request, context) && !(request.paths ?? []).some((path) => namesProtected(path));
  }

  /** The searches of a folder that ask after content from outside. Who allowed the commands on the command line allowed the ones that stand alone. */
  private searchesUnnamedFiles(request: PermissionDecisionRequest, context: PermissionCheckContext): boolean {
    const subject = context.ruleSubject;
    if (subject?.kind !== "shell") return false;
    if (subject.dialect === "powershell" && searchesListedFiles(subject.command)) return true;
    const allowed = context.start?.commandLineAllow === true;
    if (subject.dialect === "powershell") {
      const isFile = fileAmong(request.paths ?? []);
      const commands = powerShellStartedCommands(parsePowerShellCommand(subject.command)) ?? [];
      // `cat src/* | rg foo` searches the files of the pattern.
      const readsPattern = commands.some(({ written = [] }) => written.slice(1).some((word) => /^[^'"]*[*?]/u.test(word)));
      return commands.some(({ words, written, piped, alone }) => {
        const argv = words.map((word, at) => word ?? (written?.[at] === "," ? "," : ""));
        // Behind a runner (`xargs grep`, `timeout 9 rg`) stands a command like any other; `xargs` gives it names in place of the pipe.
        return startedCommands(argv, true).some((command, at, starts) => {
          // `rg` and `grep` run where they stand alone.
          const runs = allowed ? alone === "line" && /^(?:git|grep|rg)(?:\.exe)?$/iu : alone !== undefined && /^(?:grep|rg)$/iu;
          if (at === 0 && runs && runs.test(words[0] ?? "")) return false;
          return searchesWithGit(command, true) || searchesUnnamedText(command, piped === true && !readsPattern && !starts.slice(0, at).some(([runner]) => runner === "xargs"), isFile);
        });
      });
    }
    const text = analyzeShell(subject.command);
    if (!text.ok) return false;
    return !allowed && readCommandLineText(text.program).commands.some((argv) => searchesWithGit(argv));
  }

  /** The request runs without a card. With a person here it would in Default as well: after content from outside no mode answers more for
   * project work than Default. The owner's run with Allow on the command line has nobody to ask and its own conditions, so its own mode decides. */
  private runsAfterOutsideContent(request: PermissionDecisionRequest, context: PermissionCheckContext): boolean {
    return (context.start?.commandLineAllow === true ? [request] : [request, { ...request, mode: "strict" as const }]).every((asked) => ["allow", "sandbox-auto"].includes(decidePermission(asked).outcome));
  }

  /** Rule "Work after reading": a restorable write in the working folder or an isolated command that stays in it takes the decision it had before the
   * turn read a file; a folder or file allowed for the conversation is not outside for the work it was
   * allowed for, also after other content. Any other call, and any with a floor of its own, a secret or an exfiltration signal, keeps the floor. */
  private isWorkAfterReading(request: PermissionCheckResult["pipelineRequest"], category: ToolCategory, context: PermissionCheckContext): boolean {
    if (!this.asksOnlyAfterReading(request, context)) return false;
    if (category === "write") return (context.invocationCwd ?? context.projectRulesCwd) !== undefined
      && (request.fileWrite?.directoryApproved === true || request.fileWrite?.insideProject === true && request.fileWrite.checkpointAvailable === true);
    const allowed = sessionAuthorityWithheld(context.sessionId) ? [] : (context.conversationAnswers?.folders() ?? []).filter(({ work }) => work === "command").map(({ directory }) => directory);
    return request.shell?.sandboxed === true && !request.shell.escalated && !request.shell.unresolvedPath
      // read_file on a protected file asks once here too.
      && this.staysInWorkFolders(request, context, allowed, (path, named) => !(named && request.shell?.readOnlyProven && namesProtected(path)));
  }

  /** A command can name any path, so its folder and every path it names must be known and lie in the working folders. */
  private staysInWorkFolders(request: PermissionDecisionRequest, context: PermissionCheckContext, more: readonly string[], holds: (path: Parameters<typeof namesProtected>[0], named: boolean) => boolean): boolean {
    const workFolder = context.invocationCwd ?? context.projectRulesCwd;
    if (workFolder === undefined) return false;
    const folder = (context.ruleSubject?.kind === "shell" ? context.ruleSubject.cwd : undefined) ?? workFolder, start = { lexical: folder, canonical: folder };
    const members = [workFolder, ...sanitizeAllowedDirectories([...(context.projectDirectories ?? []), ...more])].map((root) => createProjectMembership(root));
    return liesIn(start, members) && holds(start, false) && (request.paths ?? []).every((path) => liesIn(path, members) && holds(path, true));
  }

  /** Nothing but the read stands against the call: no floor of its own, no other principal's run, no secret. */
  private asksOnlyAfterReading(request: PermissionCheckResult["pipelineRequest"], context: PermissionCheckContext): request is PermissionDecisionRequest {
    if (!request || request.floor || request.admissionDenial || request.exfiltration || request.secretRead || request.manualRerun ||
        request.headless && !isOwnComputerJob(context.remoteControllerAuthority) || request.unattended || request.routineTurn || request.ownerAway || request.userOwnedSurface) return false;
    return this.namesNoSecret(request, context);
  }

  /** An isolated command that is proven to only read, surely reads only what it names, and names nothing but plain files of the project folders:
   * it goes on like read_file and a build. So does one that only makes folders, with nobody there or in Allow. */
  private isIsolatedProjectRead(request: PermissionDecisionRequest, context: PermissionCheckContext): boolean {
    const makesFolders = request.onlyMakesFolders === true && (nobodyToAsk(context) || this.modeFor(context) === "allow");
    if (request.shell?.sandboxed !== true || !request.shell.readOnlyProven && !makesFolders || request.shell.unresolvedPath || request.exfiltration || request.secretRead
      || !["allow", "sandbox-auto"].includes(decidePermission(request).outcome) || !this.namesNoSecret(request, context)) return false;
    if (!makesFolders && context.ruleSubject?.kind === "shell" && context.ruleSubject.dialect === "bash" && !readsOnlyNamedFiles(context.ruleSubject.command, request.paths ?? [])) return false;
    return this.staysInWorkFolders(request, context, [], (path) => !namesProtected(path, context.sessionId));
  }

  private namesNoSecret(request: PermissionDecisionRequest, context: PermissionCheckContext): boolean {
    const evidenceFor = createPermissionPathEvidence(context.invocationCwd ?? context.projectRulesCwd ?? process.cwd());
    return (request.paths ?? []).every((path) => evidenceFor(path).secret === null);
  }

  private evaluatePermissionInDecision(
    toolName: string,
    source: ToolSource,
    category: ToolCategory,
    overlayTriggerOrigin: string | null | undefined,
    context: PermissionCheckContext,
  ): PreparedPermission {
    const unattended = registeredUnattendedStageOf(context.sessionId);
    const gitBashHost = category === "shell" && source === "builtin" && toolName === "bash" &&
      context.disposableSubstrate === undefined && isGitBashHostPlan(context.hostShellExecutionPlan);
    const turnPolicy = turnExtensionPolicyContext.getStore();
    const approvalUnavailable = nobodyToAsk(context);
    if (source === "builtin" && (toolName === BROWSER_TOOL.search || toolName === BROWSER_TOOL.execute)
      && (approvalUnavailable || unattended || turnPolicy?.unattendedStage === true)) {
      return this.capturePermission({
        tool: { name: toolName, source, kind: category },
        mode: this.modeFor(context),
        headless: true,
        sessionId: context.sessionId,
        admissionDenial: { code: "no-approver", reason: NO_APPROVER_MESSAGE },
      }, context);
    }
    const remoteGitBash = gitBashHost && !isRemoteConnection(context.remoteControllerAuthority) && (context.remoteControllerAuthority !== undefined || isRemoteUserOrigin(context.trustOrigin));
    if (gitBashHost && (unattended || turnPolicy?.unattendedStage === true || (approvalUnavailable && remoteGitBash))) {
      return this.capturePermission({
        tool: { name: toolName, source, kind: category },
        mode: this.modeFor(context),
        headless: true,
        sessionId: context.sessionId,
        admissionDenial: { code: "no-approver", reason: NO_APPROVER_MESSAGE },
      }, context);
    }
    // Wins over every other stage, headless and session grants included: no approval may run this shell.
    let admissionDenial = blockedShellPlanDenial(context.hostShellExecutionPlan) ?? context.admissionDenial;
    let exfiltration = context.exfiltration;
    const invalidMeta = category === "meta" && (source !== "builtin" || context.decisionOverride === undefined);
    if (invalidMeta) admissionDenial ??= { code: "invalid-meta", reason: "The tool has no valid host decision contract." };
    const suppliedRuleSubject = context.ruleSubject?.kind === "shell" ? context.ruleSubject : undefined;
    const requestedRuleSubject = suppliedRuleSubject && context.hostTerminalTurn ? {
      ...suppliedRuleSubject,
      dialect: context.hostTerminalTurn.shell === "pwsh" ? "powershell" as const : "bash" as const,
      cwd: context.hostTerminalTurn.physicalCwd,
      hostTerminal: { shell: context.hostTerminalTurn.shell, cwd: context.hostTerminalTurn.physicalCwd },
    } : suppliedRuleSubject;
    if (requestedRuleSubject && requestedRuleSubject.dialect !== "bash" && requestedRuleSubject.dialect !== "powershell") {
      throw new Error("Shell rule subject has no known dialect");
    }
    const hostPlan = context.hostShellExecutionPlan;
    const ordinaryHost = category === "shell" && source === "builtin" && requestedRuleSubject !== undefined &&
      requestedRuleSubject.dialect === toolName && requestedRuleSubject.hostTerminal === undefined &&
      context.disposableSubstrate === undefined && !context.disposableShellRoute &&
      !context.shellExecution?.runsSandboxed && isOrdinaryHostShellPlan(hostPlan);
    // Windows Git Bash host route: a host-proven read may still skip the sandbox-unavailable card (see inProjectReadOnly).
    const gitBashVerifiedHost = gitBashHost && requestedRuleSubject?.dialect === "bash" && requestedRuleSubject.hostTerminal === undefined &&
      !context.disposableShellRoute && !context.shellExecution?.runsSandboxed && isVerifiedGitBashReadPlan(hostPlan);
    const ownerAwayTurn = ownerAway(context.start);
    // A routine-authored instruction to a live child withholds the child's id while the child loop keeps its chat turn's
    // async context, so the id check is what marks that turn routine (owner decision 2026-12-11, "대화 턴만").
    const routineTurn = ownerAwayTurn ||
      !!context.sessionId && sessionAuthorityWithheld(context.sessionId, approvalConversationRoot(context.sessionId));
    const headlessOwnerRun = context.headless === true || approvalUnavailable && ownerAwayTurn;
    const nativeShell = isNativeShellRequest({ kind: category, name: toolName, source });
    const headlessShellExecution = headlessOwnerRun && context.nativeToolLaunch === true && nativeShell && !context.disposableShellRoute;
    // Every built-in file tool that writes carries a file policy. A template stage deletes, copies, moves and unpacks within its confirmed envelope.
    // Deleting, moving and copying count as an edit, in a template stage too.
    const headlessProjectEdit = category === "write" && source === "builtin" && (unattended !== undefined || headlessOwnerRun)
      && (context.fileWritePolicy !== undefined || isProjectFileEdit({ name: toolName, source }));
    const headless = approvalUnavailable || headlessShellExecution || headlessProjectEdit;
    let floor = context.floor;
    if (gitBashHost && headless && context.trustOrigin === "agent-message") {
      floor ??= { code: "other-principal", reason: "This action requires the user's approval." };
    }
    const hostCwd = gitBashHost || hostPlan?.executionRequest === "host" || ordinaryHost && headless ? requestedRuleSubject?.cwd : undefined;
    const cwdBatch = hostCwd !== undefined && requestedRuleSubject?.dialect === "bash" && windowsObligationsApply()
      ? batchWindowsShellWorkingDirectories(requestedRuleSubject.command, hostCwd, {
        dialect: "bash", environment: context.shellExecution?.environmentSnapshot ?? {},
      }) : undefined;
    const boundCwd = context.hostShellCwdIdentity;
    if (boundCwd !== undefined && (boundCwd === null || requestedRuleSubject?.cwd === undefined ||
      (cwdBatch === undefined ? !matchesShellWorkingDirectoryIdentity(requestedRuleSubject.cwd, boundCwd)
        : cwdBatch.identity === undefined || !sameShellWorkingDirectoryIdentity(cwdBatch.identity, boundCwd)))) {
      admissionDenial ??= { code: "shell-cwd-changed", reason: "The shell working directory changed or could not be verified. Request authorization again." };
    }
    const cwdIdentity = boundCwd !== undefined ? boundCwd ?? undefined
      : cwdBatch !== undefined ? cwdBatch.identity
        : hostCwd === undefined ? undefined : captureShellWorkingDirectoryIdentity(hostCwd);
    const ruleSubject = requestedRuleSubject === undefined ? undefined : {
      ...requestedRuleSubject, ...(cwdIdentity ? { cwd: cwdIdentity.realpath } : {}),
    };
    const projectRulesCwd = context.projectRulesCwd === requestedRuleSubject?.cwd && cwdIdentity
      ? cwdIdentity.realpath : context.projectRulesCwd;
    const projectRuleState = projectRulesCwd === undefined ? undefined : this.projectRuleScopes.stateFor(projectRulesCwd);
    const projectPolicyVersion = cwdIdentity === undefined ? undefined : this.projectRuleScopes.policyVersionFor(cwdIdentity.realpath);
    const projectRules = projectRuleState?.ok ? projectRuleState.rules : [];
    const policyError = this.rulesLoadError?.message ?? (projectRuleState?.ok === false ? projectRuleState.error.message : undefined) ?? context.permissionStoreError;
    if (policyError) admissionDenial ??= { code: "policy-unreadable", reason: policyError };
    // Direct checkDetailed callers bypass runTurn normalization; a transport-origin label is never authentication.
    if (!isRemoteControllerBoundToSession(context.remoteControllerAuthority, context.sessionId) || (isRemoteUserOrigin(context.trustOrigin) && context.remoteControllerAuthority === undefined)) {
      admissionDenial ??= { code: "remote-controller-unbound", reason: "Remote controller authentication or session binding is unavailable." };
    }
    // "고른 폴더 밖 … 에는 닿지 않는다" (owner decision 2026-12-24), also when a person is here to ask. What a program reads by
    // itself only a container can hold to the folder.
    if (isOwnComputerJob(context.remoteControllerAuthority) && (context.outsideDirectory
      || requestedRuleSubject !== undefined && !context.shellExecution?.runsSandboxed)) {
      admissionDenial ??= { code: "own-computer-folder", reason: "A job from another computer reaches only its permitted folder." };
    }
    if (isStagedTurnSource(overlayTriggerOrigin ?? null)) {
      floor ??= { code: "other-principal", reason: "This principal requires local approval for the action." };
    }
    let secretRead = context.secretRead === true;
    const pathFacts: NonNullable<PermissionDecisionRequest["pathFacts"]> = {};
    const noteTouches = (found: TouchFindings) => {
      if (found.admissionDenial) admissionDenial ??= found.admissionDenial;
      if (found.floor) floor ??= found.floor;
      secretRead ||= found.readsSecret;
      if (found.protectedEntry) pathFacts.protectedEntry ??= found.protectedEntry;
      if (found.secretPattern !== undefined) pathFacts.secretPattern ??= found.secretPattern;
    };
    const shellExecution = context.shellExecution ?? { runsSandboxed: false };
    const containedShellRoot = (headlessShellExecution || unattended && nativeShell) && shellExecution.runsSandboxed && !context.disposableSubstrate
      ? unattended?.workspaceRoot ?? context.invocationCwd ?? projectRulesCwd ?? ruleSubject?.cwd : undefined;
    const insideShellProject = containedShellRoot === undefined ? undefined : createProjectMembership(containedShellRoot);
    const additionalShellProjects = insideShellProject !== undefined && !unattended
      ? (context.projectDirectories ?? []).flatMap(configured =>
          sanitizeAllowedDirectories([configured]).map(root => ({ configured, root }))) : [];
    const isApprovedShellOperand = (path: string, spelling: "lexical" | "canonical"): boolean => {
      if (insideShellProject?.(path)) return true;
      const operand = normalize(path);
      return additionalShellProjects.some(({ configured, root }) =>
        isLexicallyWithinSandbox(operand, root, spelling === "lexical" ? [configured] : []));
    };
    let headlessTargetBlocked = insideShellProject !== undefined && containedShellRoot !== undefined && ruleSubject?.cwd !== undefined &&
      (!insideShellProject(ruleSubject.cwd) || !insideShellProject(resolveShellFilesystemPath(ruleSubject.cwd, containedShellRoot)));
    let readsBeyondProject = false, readsProtected = false;
    const activeBrokerGuest = isActiveBrokerGuestSubstrate(context.disposableSubstrate);
    const brokerGuestRoute = category === "shell" && source === "builtin" && shellExecution.runsSandboxed && activeBrokerGuest;
    // Raised after the other floors are known (it still wins over them, as before): only a sandbox-unavailable floor with nothing behind it may offer "This session".
    // The controller fallback describes a host child the live broker route never starts.
    const sandboxUnavailableAsk = !(brokerGuestRoute && context.disposableShellRoute && toolName === "bash") &&
      (gitBashHost || !isGitBashHostPlan(context.hostShellExecutionPlan)) && requiresUnsandboxedShellAsk(context.hostShellExecutionPlan);
    if (brokerGuestRoute && (typeof context.guestCwd !== "string" || !/^\/(?!\/)/u.test(context.guestCwd))) {
      admissionDenial ??= { code: "invalid-rule-target", reason: "Guest working directory is unavailable" };
    }
    // A stage session's own workspace lies in the application home and is still its project: that one fact is dropped for it, for every
    // spelling of the target. Any other protected entry, any other path and any session without a binding are decided as before.
    const stageBound = !activeBrokerGuest && context.sessionId !== undefined && boundStageWorkspace(context.sessionId) !== undefined;
    const ownStagePath = (...spellings: string[]): boolean => stageBound && spellings.every(spelling =>
      protectedControlEntryFor(spelling) === "application-home" && isOwnStageWorkspacePath(context.sessionId, spelling));
    // Reads: every stage workspace, and the run folders around them, is a protected path for every principal. Only the session bound to a
    // workspace, or a grandchild bound to the same one, reads inside it.
    const otherStageRead = (evidence: PermissionPathEvidence, target: string): boolean => !activeBrokerGuest && evidence.effect === "read"
      && [evidence.lexical, evidence.canonical].some(isStageWorkspacesPath)
      && ![evidence.lexical, target].every(spelling => isOwnStageWorkspacePath(context.sessionId, spelling));
    const withoutOwnStageFloor = (evidence: PermissionPathEvidence, target = evidence.runtimePath ?? evidence.lexical): PermissionPathEvidence =>
      evidence.protectedControl === "application-home" && ownStagePath(evidence.lexical, target) ? { ...evidence, protectedControl: undefined }
        : evidence.protectedControl === undefined && otherStageRead(evidence, target) ? { ...evidence, protectedControl: "application-home" } : evidence;
    const evidenceForPath = createPermissionPathEvidence(projectRulesCwd ?? requestedRuleSubject?.cwd ?? process.cwd(), undefined, {
      inspectHostFiles: !activeBrokerGuest,
      keyMaterialByName: unattended !== undefined && source === "builtin" && toolName === "grep_files",
    });
    // Rule "Tainted project read", also with nobody here (owner answer 2027-01-01); a protected name keeps the floor even though reads elsewhere skip it.
    if (context.taintedProjectRead && category === "read" && floor?.code === "other-principal" && floor === context.floor && !context.secretRead &&
      (!headless || turnPolicy?.withholdSessionAuthority !== true || context.content?.speaks === "schedule" || unattended !== undefined) && !isStagedTurnSource(overlayTriggerOrigin ?? null) && context.paths !== undefined && context.paths.length > 0 &&
      context.paths.every((path) => {
        const evidence = withoutOwnStageFloor(evidenceForPath(path), path.runtimePath);
        return path.effect === "read" && !evidence.admissionDenial && isPlainTouch(evidence) && !namesProtected(path, context.sessionId);
      })) {
      floor = undefined;
    }
    const insideRuleProject = headlessProjectEdit && projectRuleState?.ok ? createProjectMembership(projectRuleState.projectRoot) : undefined;
    const scheduleSwitch = source === "builtin" && !isStagedTurnSource(overlayTriggerOrigin) ? scheduleFilesMembership(context) : undefined;
    const scheduleFiles = category === "write" ? scheduleSwitch : undefined;
    let scheduleCovers = scheduleFiles !== undefined && context.fileWritePolicy?.insideProject === true && context.fileWritePolicy.checkpointAvailable === true;
    let headlessEditTargetEligible = (headlessProjectEdit || scheduleFiles !== undefined) && !!context.paths?.length &&
      (context.fileWritePolicy?.insideProject === true || context.fileWritePolicy?.destinationInsideProject === true);
    let insideGrantScope = insideRuleProject !== undefined;
    // A command is held by the isolation instead.
    if (source === "builtin" && context.ruleSubject?.kind !== "shell" && !activeBrokerGuest && context.paths?.length && projectRuleState?.ok) {
      const { projectRoot } = projectRuleState;
      const usesContent = CONTENT_EDIT_TOOLS.has(toolName);
      const rule = withLocalityDecision(() => {
        const closed = closedForReading(savedFileDenies(projectRoot, this.rules, projectRules));
        return closed && context.paths?.filter((path, index) => path.effect === "read" || usesContent || toolName === "move_file" && index === 0)
          .flatMap(path => [path.lexical, path.canonical, path.runtimePath ?? path.canonical]).map(closed).find(hit => hit !== undefined);
      });
      if (rule !== undefined) admissionDenial ??= { code: "closed-for-reading", reason: closedForReadingReason(rule) };
    }
    const fileTouches = (context.paths ?? []).map((path) => ({ path, evidence: { ...withoutOwnStageFloor(evidenceForPath(path), path.runtimePath), ...(path.newName === undefined ? {} : { renamed: true as const }) } }));
    for (const { path, evidence } of fileTouches) if (path.newName !== undefined) {
      keepSecretNames([evidence], fileTouches.filter((other) => other.path.lexical === path.newName).map((other) => other.evidence));
    }
    noteTouches(judgeTouches(fileTouches.map(({ evidence }) => evidence), { escapeReason: "The target escapes the project boundary." }));
    for (const { path, evidence } of fileTouches) {
      if (headlessEditTargetEligible) {
        // The source of a copy and an archive are only read: the answer for a read decides about it. A secret one is refused.
        headlessEditTargetEligible = path.effect === "read"
          || path.effect === "write" && path.runtimePath !== undefined && isPlainTouch(evidence) &&
          [path.lexical, path.runtimePath].every(spelling =>
            ![AGENTS_DOC_NAME, "agents.custom.md", "AGENTS.md.merged"].some(name =>
              spelling.split(/[\\/]/u).at(-1)?.toLowerCase() === name.toLowerCase()));
      }
      if (scheduleCovers && scheduleFiles && path.effect === "write") scheduleCovers = path.runtimePath !== undefined && scheduleFiles(path.lexical) && scheduleFiles(path.runtimePath);
      if (insideRuleProject && insideGrantScope) {
        insideGrantScope = path.runtimePath !== undefined && insideRuleProject(path.lexical) && insideRuleProject(path.runtimePath);
      }
    }
    const scopedSubject = context.ruleSubject?.kind !== "shell" ? context.ruleSubject : undefined;
    if (scopedSubject && ((scopedSubject.kind === "mcp" && source !== "mcp") || (scopedSubject.kind === "edit" && source !== "builtin") ||
      (scopedSubject.kind === "webfetch" && source !== "builtin" && !isHostNetworkSubject(scopedSubject)))) {
      throw new Error("Permission rule subject does not match the tool source");
    }
    if (scopedSubject && projectRuleState === undefined) throw new Error("Scoped permission rules require an explicit project scope");
    const userRules = unattended ? this.rules.filter(rule => rule.action !== "allow") : this.rules;
    const applicableProjectRules = unattended ? projectRules.filter(rule => rule.action !== "allow") : projectRules;
    const scopedRules = scopedSubject ? evaluateScopedRules(scopedSubject, projectRuleState!.projectRoot, userRules, applicableProjectRules) : undefined;
    if (scopedRules?.admissionDenial) admissionDenial ??= { code: "invalid-rule-target", reason: scopedRules.admissionDenial };
    const ownStageEdit = scopedSubject?.kind === "edit" && scopedRules?.floorCode === "protected-path" && ownStagePath(scopedSubject.cwd)
      && scopedSubject.paths.every(path => !path.split(/[\\/]/u).includes("..")
        && ownStagePath(resolveToolPathForPermission(path, scopedSubject.cwd), resolveShellFilesystemPath(path, scopedSubject.cwd)));
    if (scopedRules?.floor && !ownStageEdit) {
      if (!scopedRules.floorCode) throw new Error("Scoped permission floor has no reason code");
      floor ??= { code: scopedRules.floorCode, reason: scopedRules.floor };
    }
    if (scopedRules?.exfiltration) exfiltration ??= scopedRules.exfiltration;
    const networkScreen = scopedSubject?.kind === "webfetch" ? screenEgressRequest({ url: scopedSubject.url, allowPrivateNetwork: scopedSubject.privateNetwork },
      { serverRedirect: isServerRedirectSubject(scopedSubject) }) : undefined;
    if (networkScreen?.outcome === "screened") exfiltration ??= { reason: `Network request carries an exfiltration signal: ${networkScreen.signal}` };
    const subject = context.invocationSubject !== null && typeof context.invocationSubject === "object" && !Array.isArray(context.invocationSubject)
      ? context.invocationSubject as Record<string, unknown>
      : undefined;
    if (source === "builtin" && toolName === BROWSER_TOOL.eval && subject) {
      const tabOrigin = context.userOwnedBrowser?.origin
        ?? (context.approvalMemory?.kind === "key" && context.approvalMemory.scope.kind === "browser-origin"
          ? context.approvalMemory.scope.origin : undefined);
      const evalScreen = screenBrowserEvalInput(subject, tabOrigin);
      if (evalScreen.outcome === "screened") {
        exfiltration ??= { reason: `Browser evaluation carries an exfiltration or secret signal: ${evalScreen.signal}` };
      }
    } else if (source === "builtin" && toolName === BROWSER_TOOL.fetch && !networkScreen && typeof subject?.url === "string") {
      const fetchScreen = screenEgressRequest({ url: subject.url, allowPrivateNetwork: false });
      if (fetchScreen.outcome === "screened") {
        exfiltration ??= { reason: `Network request carries an exfiltration signal: ${fetchScreen.signal}` };
      }
    }
    const command = ruleSubject?.command;
    let floorInput: ShellFloorInput | null | undefined;
    const ruleProofLimited = command !== undefined && command.length > MAX_LITERAL_COMMAND_LENGTH;
    let analysisLimited = false;
    if (command !== undefined) {
      floorInput = prepareShellFloorInput(command, ruleSubject!.dialect);
      analysisLimited ||= floorInput === null || shellFloorInputExceeded(floorInput.parsed ?? floorInput.command);
    }
    const bound = ruleSubject?.cwd !== undefined && command !== undefined && !analysisLimited
      ? verifiedShellParsed(context.verifiedShellCommand, { command, dialect: ruleSubject.dialect, cwd: ruleSubject.cwd }) : undefined;
    const hostReadProven = (ordinaryHost || gitBashVerifiedHost) && !headless && hostPlan && isCurrentIssuedHostShellExecutionPlan(hostPlan) &&
      ruleSubject?.cwd !== undefined && command !== undefined && !analysisLimited && hasVerifiedHostRead(context.verifiedShellCommand,
        { command, dialect: ruleSubject.dialect, cwd: ruleSubject.cwd }, hostPlan);
    const parsed = command !== undefined && ruleSubject?.dialect === "bash" && !analysisLimited
      ? bound && "analysis" in bound ? bound : parseShellFloorCommand(floorInput?.parsed ?? command) : undefined;
    const parsedPowerShell = command !== undefined && ruleSubject?.dialect === "powershell" && !analysisLimited
      ? bound && "syntax" in bound ? bound : parsePowerShellCommand(command) : undefined;
    analysisLimited ||= parsed !== undefined && !parsed.analysis.ok && shellFloorParserBudgetExceeded(parsed.analysis.reason) || parsedPowerShell?.analysisLimited === true;
    // The tool never maps a drive or defines an alias, so those refuse before any card; removal can unmap a persisted drive, so it always asks.
    const driveMutation = command !== undefined && ruleSubject?.dialect === "powershell" ? powerShellDriveMutation(parsedPowerShell ?? command) : undefined;
    // Unsupported tool structure, refused before any card; the tool's own parse refuses it again after consent.
    if (command !== undefined && ruleSubject?.dialect === "powershell" && powerShellProviderVariable(command, parsedPowerShell) !== undefined) {
      admissionDenial ??= { code: "powershell-provider-variable", reason: POWERSHELL_PROVIDER_VARIABLE_REASON };
    }
    if (driveMutation === "alias") admissionDenial ??= { code: "powershell-alias-definition", reason: POWERSHELL_ALIAS_DEFINITION_REASON };
    if (driveMutation === "map") admissionDenial ??= { code: "powershell-drive-mapping", reason: POWERSHELL_DRIVE_MAPPING_REASON };
    if (driveMutation === "remove") floor ??= { code: "protected-path", reason: POWERSHELL_DRIVE_REMOVAL_REASON };
    const analysisCwd = brokerGuestRoute ? context.guestCwd : ruleSubject?.cwd;
    const shellSignals = !analysisLimited && parsed ? inspectShellCommand(parsed, analysisCwd,
      brokerGuestRoute ? new ShellFloorContext("bash", { inspectHostFiles: false }) : undefined)
      : !analysisLimited && parsedPowerShell ? inspectPowerShellCommand(parsedPowerShell, analysisCwd, undefined, context.hostShellExecutionPlan,
        brokerGuestRoute ? new ShellFloorContext("powershell", { inspectHostFiles: false }) : undefined) : undefined;
    const shellInspectionExhausted = analysisLimited || shellSignals?.analysisLimited === true;
    // The protected-write backstop limits a command whose path reading still holds: a protected write it resolves keeps its floor.
    const pathsReadable = !analysisLimited && shellSignals?.protectedWriteBackstop === true;
    analysisLimited ||= shellInspectionExhausted;
    if (shellSignals?.exfiltration) exfiltration ??= { reason: shellSignals.exfiltration };
    const shellShape = parsed && !analysisLimited && !ruleProofLimited ? analyzeShellForRules(parsed, ruleSubject?.cwd) : undefined;
    // Allow mode creates a repository where none is yet without asking (owner decision 2026-12-24). The isolated Windows shell and
    // the isolated PowerShell of any system cannot create one.
    const isolationHoldsRepositories = shellExecution.runsSandboxed && (process.platform === "win32" || ruleSubject?.dialect === "powershell");
    const holdsNoRepository = this.modeFor(context) !== "allow" ? undefined : context.guestCwd !== undefined ? context.guestHoldsNoRepository
      : isolationHoldsRepositories ? undefined : hostFolderHoldsNoRepository;
    // Allow mode does everyday git work in an existing repository without asking (owner decision 2026-12-24). An isolated command cannot write its settings.
    const heldSettings: string[] = [];
    // Owner decision 2027-01-01: with nobody there and the isolation on, git that needs the sign-in or the author's name runs too. Ave runs those parts itself.
    const unattendedGitRoute = context.unattendedGit !== undefined && this.modeFor(context) === "allow" && headlessShellExecution && !unattended
      && shellExecution.runsSandboxed && !brokerGuestRoute && context.disposableSubstrate === undefined && !subject?.run_in_background;
    const hostSettings: string[] = [];
    const everydayGit = { allowed: this.modeFor(context) === "allow", environment: shellExecution.environmentSnapshot ?? {},
      settings: brokerGuestRoute || !shellExecution.runsSandboxed, onHeldSettings: (control: string) => { heldSettings.push(control); },
      ...(unattendedGitRoute ? { onHostSettings: (control: string) => { hostSettings.push(control); } } : {}),
      absent: brokerGuestRoute ? context.guestPathIsAbsent ?? (() => false) : hostPathIsAbsent };
    // A confirmed broker guest route resolves drive-less operands as guest (Linux) paths. Host routes, and any substrate the live broker does not confirm, keep host semantics and the unchanged floor.
    const shellPaths = !shellInspectionExhausted && command !== undefined && analysisCwd !== undefined && ruleSubject?.dialect === "bash"
      ? inspectShellPermissionPaths(command, analysisCwd, { dialect: ruleSubject.dialect, environment: shellExecution.environmentSnapshot ?? {}, holdsNoRepository, everydayGit,
          ...(brokerGuestRoute ? { guestPosixPaths: true as const, guestCwd: analysisCwd } : { windowsNativeInvocation: context.windowsNativeInvocation }) }, parsed, cwdBatch?.observeDirectory) : undefined;
    const readsPowerShell = hostPlan?.platform === "win32" && isPowerShellStartupPinned(hostPlan.platform, hostPlan);
    const isolatedPowerShell = readsPowerShell && powerShellReadFromText(hostPlan) && shellExecution.runsSandboxed && !context.shellEscalated;
    const powerShellPaths = (!shellInspectionExhausted || pathsReadable) && command !== undefined && ruleSubject?.dialect === "powershell" && analysisCwd !== undefined
      ? inspectPowerShellPermissionPaths(parsedPowerShell ?? command, analysisCwd, shellExecution.environmentSnapshot ?? {}, undefined,
        { inspectHostFiles: !brokerGuestRoute, holdsNoRepository, everydayGit, windowsNativeInvocation: brokerGuestRoute ? undefined : context.windowsNativeInvocation, isolated: isolatedPowerShell }) : undefined;
    if (context.unattendedGit) {
      const program = ruleSubject?.dialect !== "powershell" && parsed?.analysis.ok ? parsed.analysis.program : undefined;
      context.unattendedGit.line = !unattendedGitRoute ? undefined : shellPaths?.gitWorkOnly ? readUnattendedGitLine(program)
        : powerShellPaths?.gitWorkOnly && command !== undefined ? readUnattendedPowerShellGitLine(command, powerShellPaths.plan) : undefined;
      if (context.unattendedGit.line === undefined) heldSettings.push(...hostSettings);
      else context.unattendedGit.runBegan = context.sessionId === undefined ? undefined : this.runsBegan.get(context.sessionId);
      if (unattendedGitRoute && (program ? pipesGitPush(program) : powerShellPaths && !powerShellPaths.gitWorkOnly && PIPED_POWERSHELL_GIT_PUSH.test(command ?? ""))) admissionDenial ??= { code: "contained-host-required", reason: PIPED_GIT_PUSH_REASON };
    }
    if (context.newRepositories) context.newRepositories.controls = shellExecution.runsSandboxed && shellPaths?.unknownProtectedWrite === undefined ? shellPaths?.newRepositories ?? [] : [];
    const shellAnalysisLimited = context.shellAnalysisLimited === true || floor?.code === "shell-analysis-limit" || shellInspectionExhausted ||
      shellPaths?.unproven?.kind === "analysis-limit" || powerShellPaths?.evidenceLimitExceeded === true;
    const credentialStore = powerShellPaths?.credentialStore;
    if (credentialStore) admissionDenial ??= { code: "credential-store", reason: credentialStore };
    const unknownProtectedWrite = shellPaths?.unknownProtectedWrite ?? powerShellPaths?.unknownProtectedWrite;
    // The isolated shell cannot create a repository's control folder; the host route asks with the card that names it.
    // "드라이브루트삭제는 하네스수준에서 막읍시다", "c뿐만아니라 모든드라이브루트는 삭제를 막음" (owner decisions 2027-01-01): before every mode, rule, grant and card.
    if (shellPaths?.deletesDriveRoot || powerShellPaths?.deletesDriveRoot) admissionDenial = { code: "drive-root-delete", reason: t("shellExecution.driveRootDelete") };
    if ((shellPaths?.createsRepository || powerShellPaths?.createsRepository) && isolationHoldsRepositories
      && !brokerGuestRoute && context.disposableSubstrate === undefined && !headless && !unattended && hostPlan?.executionRequest !== "host") {
      admissionDenial ??= { code: "contained-host-required", reason: CONTAINED_REPOSITORY_CREATION_REASON };
    }
    if (process.platform === "linux" && shellExecution.runsSandboxed && !brokerGuestRoute && context.disposableSubstrate === undefined
      && shellPaths?.clonedInto?.some((folder) => folder === analysisCwd || shellExecution.allowedDirectories?.includes(folder))) {
      admissionDenial ??= { code: "contained-host-required", reason: CONTAINED_CLONE_INTO_FOLDER_REASON };
    }
    // The isolation keeps the settings of the repositories in its write folders read-only in every mode.
    if (context.disposableSubstrate === undefined && heldSettings.some((control) => [analysisCwd, ...(shellExecution.allowedDirectories ?? [])].some((folder) => folder !== undefined && isPathAllowed(control, { directories: [folder] })))) {
      admissionDenial ??= { code: "contained-host-required", reason: CONTAINED_REPOSITORY_SETTINGS_REASON };
    }
    if (unknownProtectedWrite) floor ??= { code: "protected-path", reason: unknownProtectedWrite };
    const openWrites = [shellPaths, powerShellPaths].flatMap((found) => found ? openWritesOf(found) : []);
    if (openWrites.length > 0) pathFacts.openWrites = openWrites;
    const hostBoundWriteTargets = shellExecution.environmentSnapshot !== undefined && shellPaths?.resolvedWriteTargetsOnly === true;
    const headlessGitBashFloor = gitBashHost && headless && sandboxUnavailableAsk;
    const shellAllowedDirectories = headlessGitBashFloor ? [...(shellExecution.allowedDirectories ?? [])] : [];
    const inHookFolder = context.hookStartFolder === undefined || brokerGuestRoute ? undefined : createProjectMembership(context.hookStartFolder);
    const inHookData = context.hookDataFolder === undefined || brokerGuestRoute ? undefined : createProjectMembership(context.hookDataFolder);
    const shellTouches = [...(shellPaths?.paths ?? []), ...(powerShellPaths?.paths ?? [])].map((path) => withoutOwnStageFloor(path))
      .map((path) => inHookFolder ? openHookFolderRead(path, inHookFolder) : path)
      .map((path) => inHookData?.(path.lexical) && inHookData(path.canonical) && path.protectedControl === "application-home" ? { ...path, protectedControl: undefined } : path);
    // The isolation holds the saved file rules itself. Without it, and on Windows, a command that names a closed file is refused.
    const ruleNamedBy = projectRuleState?.ok && !brokerGuestRoute && !(shellExecution.runsSandboxed && process.platform !== "win32")
      ? savedRuleOfCommand(savedFileDenies(projectRuleState.projectRoot, this.rules, projectRules)) : undefined;
    const closedBy = ruleNamedBy && shellTouches.map(ruleNamedBy).find(rule => rule !== undefined);
    if (closedBy !== undefined) admissionDenial ??= { code: "closed-for-reading", reason: closedForReadingReason(closedBy) };
    if (insideShellProject !== undefined) for (const touch of shellTouches) {
      const beyondProject = touch.secret !== null || !isApprovedShellOperand(touch.lexical, "lexical") || !isApprovedShellOperand(touch.canonical, "canonical") ||
        !ownStagePath(touch.lexical, touch.runtimePath ?? touch.canonical) && namesProtected(touch);
      // A stage reads the protected files of its workspace by command as by tool.
      if (beyondProject && unattended !== undefined && touch.effect === "read" && touch.secret === null && isApprovedShellOperand(touch.lexical, "lexical") && isApprovedShellOperand(touch.canonical, "canonical")) readsProtected = true;
      else if (touch.effect === "read" && touch.secret === null) readsBeyondProject ||= beyondProject;
      else headlessTargetBlocked ||= beyondProject;
    }
    // An outside file that the isolation lets a command read must not leave beside a connection without an answer.
    if (isolatedPowerShell && powerShellPaths?.plan && plansConnection(powerShellPaths.plan) && analysisCwd !== undefined) {
      const inside = createProjectMembership(context.invocationCwd ?? analysisCwd);
      if (powerShellPaths.sendsFromUnknownFolder && powerShellPaths.paths.length > 0 || powerShellPaths.paths.some((path) => path.effect === "read" && path.startsProgram !== true && !inside(path.canonical))) {
        exfiltration ??= { reason: "The command opens a connection and names a file outside the project." };
      }
    }
    noteTouches(judgeTouches(shellTouches, {
      escapeReason: "The shell target escapes the project boundary.",
      deleteRoots: brokerGuestRoute
        ? [analysisCwd, getActiveWorkloadBrokerProjection()?.workload.home].filter((path): path is string => typeof path === "string" && /^\/(?!\/)/u.test(path) && !path.includes("\0"))
        : [projectRulesCwd ?? ruleSubject?.cwd ?? process.cwd()],
      inspectHostFiles: !brokerGuestRoute,
      leaves: (touch) => headlessGitBashFloor && analysisCwd !== undefined && !validateSandboxPath(touch.runtimePath ?? touch.canonical, analysisCwd, shellAllowedDirectories).allowed,
    }));
    // Owner answer 2027-01-01: with nobody there a secret file that the command names is never read, whatever started the run and whatever rule or mode would allow it.
    const shellText = ruleSubject === undefined || brokerGuestRoute ? undefined : ruleSubject.dialect === "bash" ? parsed?.analysis.ok ? parsed.analysis.program : undefined
      : powerShellPaths?.plan;
    secretRead ||= shellText !== undefined && analysisCwd !== undefined && readsSecretOfHistory(readCommandLineText(shellText).commands, analysisCwd);
    if ((category === "read" || category === "shell") && secretRead && approvalUnavailable) admissionDenial ??= { code: "no-approver", reason: NO_APPROVER_MESSAGE };
    // Owner decision 2027-01-02: "모드의 연결 규칙대로". With nobody there an isolated command that sends an ordinary project file gets the answer of any other one; its connection is judged apart.
    const nobodySends = (approvalUnavailable || unattended !== undefined) && shellExecution.runsSandboxed && !context.shellEscalated;
    // Looked up only behind the proof: a command that runs elsewhere must not touch this computer's folders.
    const projectFolders = () => [context.invocationCwd ?? projectRulesCwd ?? analysisCwd ?? "", ...sanitizeAllowedDirectories(context.projectDirectories ?? [])].filter(Boolean).map((root) => createProjectMembership(root));
    const ordinaryFilesOnly = () => {
      const folders = projectFolders();
      // `.ENV` holds the same as `.env`, also where the two are different files.
      return shellTouches.length > 0 && shellTouches.every((touch) => isPlainTouch(touch) && !namesProtected(touch) && liesIn(touch, folders) && isSensitivePath(touch.lexical.toLowerCase(), "read") === null && !isExistingFolder(touch.canonical));
    };
    const readsOtherFile = () => {
      const folders = projectFolders();
      return shellTouches.some((touch) => touch.effect === "read" && touch.startsProgram !== true && (!isPlainTouch(touch) || namesProtected(touch) || !liesIn(touch, folders)));
    };
    const plainTransfer = nobodySends || context.isOwnAddress ? powerShellPaths?.onePlainTransfer ?? (ruleSubject?.dialect === "bash" && parsed?.analysis.ok ? onePlainTransfer(parsed.analysis.program) : undefined) : undefined;
    const sendsProjectFile = nobodySends && !brokerGuestRoute && Boolean(shellSignals?.exfiltration) && exfiltration?.reason === shellSignals?.exfiltration && shellSignals?.sensitive === null && !secretRead && analysisCwd !== undefined
      && plainTransfer?.does === "send" && ordinaryFilesOnly();
    // Owner answers 2027-01-02: "모드대로" for a new connection and "모드의 연결 규칙대로" for a file that is sent. How a command-line run was started decides its commands instead.
    const transfersByMode = (headlessShellExecution || unattended !== undefined) && !startedOnCommandLine(context.start) && !brokerGuestRoute && !secretRead &&
      plainTransfer !== undefined && (sendsProjectFile || plainTransfer.does === "fetch" && exfiltration === undefined) && !plainTransfer.savesAnswer
      // As for `web_fetch`: an address that carries a secret or hidden data is not opened.
      && URL.canParse(plainTransfer.address) && screenEgressRequest({ url: plainTransfer.address, allowPrivateNetwork: false }).outcome !== "screened";
    // One plain command that only gets an address of this computer or the home network runs where the user wrote that address.
    const getsOwnAddress = shellExecution.runsSandboxed && !context.shellEscalated && !brokerGuestRoute && !secretRead && exfiltration === undefined && plainTransfer?.does === "fetch" && !plainTransfer.savesAnswer
      && isOwnNetworkHostname(URL.parse(plainTransfer.address)?.hostname ?? "")
      ? context.isOwnAddress?.(plainTransfer.address) ? "written" as const : "other" as const : undefined;
    if (getsOwnAddress === "written" && floor?.code === "other-principal") floor = undefined;
    const sendAlone = nobodySends && !unattended && !sendsProjectFile && !brokerGuestRoute && context.headless !== true && this.modeFor(context) !== "strict" && (context.floor === undefined || context.start?.commandLineAllow === true)
      && Boolean(shellSignals?.exfiltration || shellPaths?.composedTransfer) && shellSignals?.sensitive === null && !secretRead && ordinaryFilesOnly();
    // Text that a variable or a substitution makes is not sent with nobody there.
    if ((approvalUnavailable || unattended) && shellPaths?.composedTransfer) admissionDenial ??= { code: "no-approver", reason: NO_APPROVER_MESSAGE };
    // So is any other word that the line does not show, where the line also reads a protected file or one outside the project.
    else if (approvalUnavailable && !brokerGuestRoute && (shellPaths?.unreadTransfer || powerShellPaths?.unreadTransfer) && readsOtherFile()) admissionDenial ??= { code: "no-approver", reason: NO_APPROVER_MESSAGE };
    if (sendsProjectFile) exfiltration = undefined;
    if (shellAnalysisLimited) {
      floor ??= { code: "shell-analysis-limit", reason: context.shellUnresolvedOperand ? SHELL_UNRESOLVED_OPERAND_REASON : SHELL_ANALYSIS_LIMIT_REASON };
    }
    const otherFloor = floor;
    const competingFloor = floor !== undefined;
    if (sandboxUnavailableAsk && !shellAnalysisLimited) {
      floor = context.floor ?? { code: "sandbox-unavailable", reason: gitBashHost ? t("shellExecution.gitBashHostApproval") : windowsDenyUnenforceableAtBoot() === "network" ? t("shellExecution.denyUnenforceableAsk")
        : windowsDenyUnenforceableAtBoot() === "path" ? t("shellExecution.denyPathUnenforceableAsk")
        : SANDBOX_UNAVAILABLE_REASON };
    }
    const floorSessionEligible = !gitBashHost && !unattended && sandboxUnavailableAsk && !competingFloor;
    const shadowedFloor = otherFloor !== undefined && otherFloor !== floor ? otherFloor : undefined;
    const terminalFloorSubject = source === "builtin" && toolName === "terminal_run" && context.hostTerminalTurn !== undefined;
    const floorSessionGranted = floorSessionEligible && context.hostShellExecutionPlan !== undefined && requestedRuleSubject !== undefined &&
      (requestedRuleSubject.dialect === toolName || terminalFloorSubject) &&
      this.holdsFloorSessionGrant(context);
    const sessionRules = unattended ? [] : this.sessionRulesInScope(context.sessionId, context.remoteControllerAuthority);
    const ruleScopes = [userRules, applicableProjectRules, sessionRules,
      ...(headless && ordinaryHost ? [this.persistedUserRules.filter(rule => rule.action !== "allow")] : [])];
    const approvalKey = normalizeApprovalCacheKey(context.approvalCacheKey);
    const denyTargets = approvalKey ? [toolName, approvalKey] : [toolName];
    const allowTarget = approvalKey ?? toolName;
    const matchingRule = (action: PermissionRule["action"]) => ruleScopes.flat().find((rule) =>
      rule.action === action && (!rule.source || rule.source === source) && !isRuleSpecifier(rule.pattern) &&
      (action === "allow" ? globMatch(allowTarget, rule.pattern) && grantCovers(normalizeTier(rule.tier), category) : denyTargets.some((target) => globMatch(target, rule.pattern))));
    const deny = matchingRule("deny");
    const shellDeny = ruleSubject === undefined || deny !== undefined ? undefined : shellDenyOnBoundedPrefix({
      command: ruleSubject.command, dialect: ruleSubject.dialect, cwd: ruleSubject.cwd, parsed, parsedPowerShell, ruleScopes,
      analysisLimited: shellAnalysisLimited,
    });
    const rules: NonNullable<PermissionDecisionRequest["rules"]> = {};
    let ruleAnalysisAsk: string | undefined;
    let standingProjectGrant: string | undefined;
    let scheduleGrant = false;
    let standingApprovalGeneration: string | undefined;
    let savedHostProof: Pick<ShellAllowRuleAuthorization, "cwdIdentity" | "persistedPolicyVersions"> | undefined;
    let exactHostRuleProof: Pick<ShellAllowRuleAuthorization, "cwdIdentity" | "persistedPolicyVersions" | "gitBashExecutable"> | undefined;
    const networkRule = context.unattendedNetworkRule;
    if (deny || shellDeny?.pattern !== undefined || scopedRules?.decision === "deny" || networkRule?.decision === "deny") rules.deny = deny?.pattern ?? shellDeny?.pattern ?? scopedRules?.pattern ?? networkRule?.pattern ?? "Deny rule matched";
    if (rules.deny === undefined && shellDeny?.analysisRefused) {
      admissionDenial ??= { code: "shell-analysis-limit", reason: shellDeny.undecided === undefined
        ? "Shell analysis could not check saved deny rules for this command."
        : `Shell analysis could not read ${unreadWord(shellDeny.undecided.word)}, so it could not check the saved deny rule ${shellDeny.undecided.pattern} for this command.` };
    }
    if (admissionDenial === undefined && rules.deny === undefined) {
      const shellRuleScopes = ruleScopes.map(scope => scope.filter(rule => rule.action !== "deny"));
      const evaluateCommandRules = (scopes: ReadonlyArray<readonly PermissionRule[]>) => !shellAnalysisLimited && parsed
        ? evaluateShellSubject({ command: parsed, cwd: ruleSubject?.cwd, exactAllowOnly: shellSignals?.exactLiteralEvaluation === true,
          ...(ruleSubject?.hostTerminal === undefined ? {} : { hostTerminal: ruleSubject.hostTerminal }) }, ...scopes)
        : !shellAnalysisLimited && parsedPowerShell
          ? evaluatePowerShellSubject({ command: parsedPowerShell, cwd: ruleSubject?.cwd, hostShellExecutionPlan: hostPlan,
            exactAllowOnly: shellSignals?.exactLiteralEvaluation === true, hostTerminal: ruleSubject?.hostTerminal }, ...scopes)
          : undefined;
      const shellRules = evaluateCommandRules(shellRuleScopes);
      // The exact saved rule can answer the sole no-confinement floor with verified boot home privacy.
      // A bound terminal still needs its surface decision. A shell launch also needs the physical cwd and persisted rule proof.
      const exactRuleCwdIdentity = (floorSessionEligible || gitBashHost && sandboxUnavailableAsk && !competingFloor && !secretRead) && exactRulePassesUnsandboxedShellAsk(context.hostShellExecutionPlan) && !shellAnalysisLimited &&
        ruleSubject !== undefined && requestedRuleSubject?.cwd !== undefined &&
        ((ruleSubject.dialect === toolName && ruleSubject.hostTerminal === undefined) || terminalFloorSubject)
        ? cwdIdentity ?? captureShellWorkingDirectoryIdentity(requestedRuleSubject.cwd) : undefined;
      const exactRuleProjectVersion = exactRuleCwdIdentity === undefined ? undefined : projectPolicyVersion ?? this.projectRuleScopes.policyVersionFor(exactRuleCwdIdentity.realpath);
      const exactRuleVersions = this.userRulesVersion && this.userRulesVersion.withheld !== true && exactRuleProjectVersion && exactRuleProjectVersion.withheld !== true &&
        isPersistedPolicyVersionCurrent(this.userRulesVersion) && isPersistedPolicyVersionCurrent(exactRuleProjectVersion)
        ? Object.freeze([this.userRulesVersion, exactRuleProjectVersion]) : undefined;
      if (exactRuleCwdIdentity && exactRuleVersions && ruleSubject?.cwd !== undefined && command !== undefined && deny === undefined &&
        shellDeny?.pattern === undefined && !shellDeny?.unreadable) {
        const savedRuleScopes = shellRuleScopes.slice(0, 2);
        const exact = exactShellRuleFor(ruleSubject.dialect, command, ruleSubject.cwd, context.verifiedShellCommand, context.hostShellExecutionPlan);
        const gitBashExecutable = gitBashHost && !remoteGitBash && (headless || !startedOnCommandLine(context.start)) && exact !== null && !shellSignals?.sensitive &&
          (!headlessGitBashFloor || shellPaths?.unproven === null) &&
          projectRuleState?.ok === true && projectRules.some(rule => rule.gitBashExecutable !== undefined) &&
          shellExecution.environmentSnapshot !== undefined && shellExecution.allowedDirectories !== undefined
          ? resolveGitBashExecutable({ command, cwd: exactRuleCwdIdentity.realpath, projectRoot: projectRuleState.projectRoot,
            environment: shellExecution.environmentSnapshot, allowedDirectories: shellExecution.allowedDirectories,
            sessionId: context.sessionId, verifiedCommand: context.verifiedShellCommand })
          : undefined;
        const eligibleScopes = !gitBashHost ? savedRuleScopes : [gitBashExecutable === undefined ? [] :
          projectRules.filter(rule => rule.action === "allow" && sameShellExecutable(rule.gitBashExecutable, gitBashExecutable.executable))];
        const saved = parsed ? evaluateShellSubject({ command: parsed, cwd: ruleSubject.cwd, gitBashHost,
          exactAllowOnly: !gitBashHost || shellSignals?.exactLiteralEvaluation === true }, ...eligibleScopes)
          : parsedPowerShell ? evaluatePowerShellSubject({ command: parsedPowerShell, cwd: ruleSubject.cwd, hostShellExecutionPlan: context.hostShellExecutionPlan, exactAllowOnly: true }, ...savedRuleScopes) : undefined;
        const pattern = saved?.decision === "allow" && saved.patterns.length === 1 ? saved.patterns[0] : undefined;
        // A rule set in code (`setRules`) is not a saved rule, even when the rules file repeats it.
        if (pattern !== undefined && (gitBashHost ? gitBashExecutable !== undefined
          : pattern === exact && !this.baseRules.some((rule) => rule.action === "allow" && rule.pattern === pattern))) {
          if (gitBashHost) rules.gitBashHostRule = pattern;
          else rules.exactHostRule = pattern;
          exactHostRuleProof = { cwdIdentity: exactRuleCwdIdentity, persistedPolicyVersions: exactRuleVersions,
            ...(gitBashExecutable === undefined ? {} : { gitBashExecutable }) };
        }
      }
      const ask = matchingRule("ask");
      if (ask || shellRules?.askMatch !== undefined || scopedRules?.decision === "ask" || networkRule?.decision === "ask") {
        rules.ask = ask?.pattern ?? shellRules?.askMatch ??
          (scopedRules?.decision === "ask" ? scopedRules.pattern : undefined) ?? networkRule?.pattern ?? "Ask rule matched";
      }
      if (shellRules?.analysisComplete === false && shellRules.askMatch === undefined) ruleAnalysisAsk = shellRules.reason;
      if (!shellAnalysisLimited && shellDeny?.unreadable) ruleAnalysisAsk ??= "Shell analysis could not inspect every command for restrictions.";
      if (headless && ordinaryHost && hostPlan && !unattended && !floor && !exfiltration && !secretRead &&
          !admissionDenial && rules.deny === undefined && rules.ask === undefined && ruleAnalysisAsk === undefined &&
          cwdIdentity && !shellAnalysisLimited && !ruleProofLimited && isCurrentIssuedHostShellExecutionPlan(hostPlan) &&
          (toolName !== "powershell" || isPowerShellStartupPinned(hostPlan.platform, hostPlan)) &&
          this.userRulesVersion && !this.userRulesVersion.withheld && projectPolicyVersion && !projectPolicyVersion.withheld &&
          isPersistedPolicyVersionCurrent(this.userRulesVersion) && isPersistedPolicyVersionCurrent(projectPolicyVersion)) {
        const durableProject = this.projectRuleScopes.stateFor(cwdIdentity.realpath);
        const saved = evaluateCommandRules([this.persistedUserRules, durableProject?.ok ? durableProject.rules : []]);
        if (saved?.decision === "allow") {
          rules.savedHostAllow = saved.patterns.join(", ");
          savedHostProof = { cwdIdentity, persistedPolicyVersions: Object.freeze([this.userRulesVersion, projectPolicyVersion]) };
        }
      }
      if (headlessEditTargetEligible && insideGrantScope && !floor && !secretRead && !exfiltration && rules.ask === undefined &&
          scopedSubject?.kind === "edit" && scopedSubject.targets !== undefined && projectRuleState?.ok) {
        if (context.fileWritePolicy?.projectApprovalGeneration !== undefined) {
          standingProjectGrant = "A saved project approval covers the requested targets.";
          standingApprovalGeneration = context.fileWritePolicy.projectApprovalGeneration;
        } else if (projectRulesCwd !== undefined) {
          const version = this.projectRuleScopes.policyVersionFor(projectRulesCwd);
          if (version && !version.withheld && isPersistedPolicyVersionCurrent(version)) {
            const savedEdit = evaluateScopedRules(scopedSubject, projectRuleState.projectRoot, projectRules);
            if (savedEdit.decision === "allow") standingProjectGrant = savedEdit.pattern ?? "A saved project rule covers this file.";
          }
        }
      }
      if (standingProjectGrant === undefined && scheduleCovers && headlessEditTargetEligible && !floor && !secretRead && !exfiltration && rules.ask === undefined) {
        standingProjectGrant = "The person lets this schedule change files in its project.";
        scheduleGrant = true;
      }
      if (!unattended) {
        const allow = matchingRule("allow");
        if (allow || shellRules?.decision === "allow" || scopedRules?.decision === "allow" || networkRule?.decision === "allow") rules.allow = allow?.pattern ?? (shellRules?.decision === "allow" ? shellRules.patterns.join(", ") : scopedRules?.decision === "allow" ? scopedRules.pattern : networkRule?.pattern) ?? "Allow rule matched";
        if (floorSessionGranted) rules.floorSession = "You allowed shell commands without the sandbox for this session.";
        if (source === "builtin" && category === "meta" && context.decisionOverride === "always-allow-with-audit") rules.allow ??= "The host operation supplies its own audited decision.";
        if (context.fileWritePolicy?.directoryApproved) rules.remembered = "The user allowed this write for the conversation or together with its folder.";
        const grant = this.alwaysAllowed.get(allowTarget);
        if (grant !== undefined && grantCovers(grant, category)) rules.remembered = "Previous approval covers this tool.";
      }
    }
    const unattendedPowerShell = unattended && parsedPowerShell && !analysisLimited && !ruleProofLimited
      ? powerShellRuleShape(parsedPowerShell) : undefined;
    // Meta is host dispatch metadata; normalize its authenticated contract to an effect kind.
    const effectKind = category === "meta" && !invalidMeta
      ? context.decisionOverride === "always-allow-with-audit" ? "read" : "write"
      : category;
    const mediatedConnection = unattended !== undefined && context.unattendedNetwork?.connection === true;
    let askRuleSubject: string | undefined;
    if (rules.ask !== undefined && !exfiltration && !floor && !unattended &&
        context.sessionId && context.invocationSubject !== undefined &&
        !sessionAuthorityWithheld(context.sessionId, approvalConversationRoot(context.sessionId))) {
      askRuleSubject = sha256Hex(exactCanonicalStringify({
        toolName, source, category, rule: rules.ask, approvalKey: approvalKey ?? null,
        invocation: context.invocationSubject, trustOrigin: context.trustOrigin ?? null,
        cwd: cwdIdentity?.realpath ?? context.invocationCwd ?? projectRulesCwd ?? null,
        route: context.hostShellExecutionPlan?.mode ?? null,
        paths: [...(context.paths ?? []), ...(shellPaths?.paths ?? []), ...(powerShellPaths?.paths ?? [])]
          .map(path => [path.lexical, path.canonical, path.runtimePath ?? null, path.effect]),
      }));
    }
    // Owner decision 2026-12-07 (reference level): an attended local shell outside every retained floor may be allowed for this
    // conversation, and a literal pwd or echo in an approved project root runs without a card. Over the remote connection the person
    // gets both as at this computer (owner decision 2026-12-24).
    const conversationCwd = cwdIdentity?.realpath ?? requestedRuleSubject?.cwd;
    const plainCommand = category === "shell" && source === "builtin" && (toolName === "bash" || toolName === "powershell") &&
      requestedRuleSubject !== undefined && requestedRuleSubject.dialect === toolName && requestedRuleSubject.hostTerminal === undefined &&
      conversationCwd !== undefined && command !== undefined && context.sessionId !== undefined && context.sessionId.length > 0 &&
      context.hostTerminalTurn === undefined && context.userOwnedBrowser === undefined && !context.agentBrowser &&
      admissionDenial === undefined && rules.deny === undefined && rules.ask === undefined && ruleAnalysisAsk === undefined &&
      !exfiltration && !secretRead && !shellAnalysisLimited && !ruleProofLimited && !context.manualRerun && !competingFloor &&
      shellPaths?.unproven == null &&
      // Inside the sandbox-unavailable floor only the Git Bash host plan qualifies, as for its saved exact rules: any other fallback
      // from a requested sandbox to the host keeps its forced card (consent to run outside the sandbox).
      (floor === undefined || floor.code === "sandbox-unavailable" && isGitBashHostPlan(context.hostShellExecutionPlan) && exactRulePassesUnsandboxedShellAsk(context.hostShellExecutionPlan)) &&
      (toolName === "powershell" ? parsedPowerShell !== undefined && !parsedPowerShell.analysisLimited
        : shellShape?.ok === true && shellShape.hidden.length === 0 &&
          shellShape.commands.every(leaf => typeof leaf.argv[0] === "string" && !RUNS_OTHER_CODE.has(leaf.argv[0])));
    const literalCommandHere = plainCommand && context.sessionId !== undefined && !sessionAuthorityWithheld(context.sessionId, approvalConversationRoot(context.sessionId)) && !headless && !unattended && !startedOnCommandLine(context.start);
    const attendedCommand = literalCommandHere && (context.remoteControllerAuthority === undefined || isRemoteConnection(context.remoteControllerAuthority));
    const conversationCommand = attendedCommand && powerShellPaths?.unproven !== true;
    // Owner decision 2026-12-24: files the turn read itself do not take the choice from an isolated command.
    const conversationEligible = conversationCommand && (context.trustOrigin === undefined || isUntaintedToolTrustOrigin(context.trustOrigin)
      || onlyFileReads(context.content) && shellExecution.runsSandboxed && !context.shellEscalated && floor === undefined);
    const workPlan = toolName === "bash" ? parsed?.analysis.ok ? planBashWork(parsed.analysis.program) : undefined
      : readsPowerShell && powerShellPaths?.plan && planAnswers(powerShellPaths.plan) ? powerShellPaths.plan : undefined;
    // The same with the commands that only a person answers for; a run from the command line has its own judgement of those.
    const shownPlan = toolName === "powershell" ? readsPowerShell && powerShellPaths?.plan && planAnswers(powerShellPaths.plan, true) ? powerShellPaths.plan : undefined : workPlan;
    const inProject = (shownPlan ?? workPlan) && context.invocationCwd !== undefined ? createProjectMembership(context.invocationCwd) : undefined;
    const workDialect = toolName === "powershell" ? toolName : "bash";
    // With a person there, before content from outside, code may read outside the project, as a command that only reads does.
    const codeStays = !attendedCommand || context.trustOrigin !== undefined && !isUntaintedToolTrustOrigin(context.trustOrigin);
    const staysInProject = (plan = workPlan) => context.invocationCwd !== undefined && conversationCwd !== undefined && plan !== undefined && inProject !== undefined &&
      (codeStays ? (shellPaths ?? powerShellPaths)?.paths : shellPaths?.paths ?? powerShellPaths?.commandPaths)?.every(path => isPlainProjectPath(path, path.startsProgram && isProgramFile(path.lexical) ? () => true : inProject)) === true &&
      workStaysInProject(plan, conversationCwd, context.invocationCwd, workDialect, codeStays);
    const confinedCall = nativeShell && context.nativeToolLaunch && isConfinedHostShellExecution(hostPlan, context.disposableSubstrate) &&
      shellExecution.runsSandboxed && !context.shellEscalated && !context.outsideDirectory && command !== undefined && subject?.command === command && floor === undefined;
    const confinedCommand = confinedCall && !turnPolicy?.unattendedStage && !isStagedTurnSource(overlayTriggerOrigin) && context.sessionId !== undefined;
    const confinedRootCommand = confinedCommand && context.sessionId !== undefined && approvalConversationRoot(context.sessionId) === context.sessionId;
    const isolatedCommand = confinedCommand &&
      (context.trustOrigin === "file-content" ? keepsIsolatedCommands(context.content, context.start, this.modeFor(context) === "allow") : context.trustOrigin !== undefined && isUntaintedToolTrustOrigin(context.trustOrigin));
    const isolatedRootCommand = isolatedCommand && confinedRootCommand;
    // Owner decision 2026-12-31: "명령줄에서 허용으로 실행한 작업은 앞에 사람이 없어도 격리된 명령을 묻지 않고 실행한다." The answer is the one Allow mode gives
    // with a person there. What a text hides is held by the isolation, as in a script file; what it names is judged here and by the floors above.
    const shellRestricted = ruleScopes.flat().some(rule => rule.action !== "allow" && /^(?:Bash|PowerShell)\(/u.test(rule.pattern));
    const unattendedTextStaysHere = (): boolean => {
      const program = toolName === "bash" ? parsed?.analysis.ok ? parsed.analysis.program : undefined : shownPlan;
      // Ave has no plan of a cmdlet, nor of a program with a grammar of its own behind a pipe (on Windows `curl.exe` is one). The plain form of a send is read completely.
      if (program === undefined) return sendsProjectFile;
      const text = readCommandLineText(program);
      // After content from outside and a file read a person gets a card for a deletion; the project's own programs go on (owner decision 2026-12-31).
      return !text.actsElsewhere && !(shellRestricted && text.handsOnShellText) && !(context.floorSetAside && text.commands.some(discardsFiles))
        && !namesKeptFile(text.handedOn, context.invocationCwd ?? conversationCwd);
    };
    const commandLineWork = isolatedRootCommand && headlessShellExecution && this.isUnattendedCommandLineRun(context) &&
      // The code of a PowerShell text counts like a script file by the files it names.
      (shownPlan === undefined ? toolName === "bash" || sendsProjectFile : staysInProject(shownPlan)) &&
      // On Windows a path such as `/etc/passwd` has no place to compare with the project; it is outside in every form of a command.
      shellPaths?.unmappedFile !== true && unattendedTextStaysHere();
    // Owner answer 2027-01-02 ("실행하기"): the switch of a schedule also runs its project's builds, tests and scripts with nobody there, where the isolation
    // closes secret files to them. A command that itself writes, copies or moves files is none of these.
    const scheduleCommand = confinedCall && plainCommand && approvalUnavailable && isolationClosesSecretFiles(hostPlan?.platform) &&
      context.invocationCwd !== undefined && scheduleSwitch?.(context.invocationCwd) === true;
    const scheduleProgram = scheduleCommand && workPlan !== undefined && shellSignals?.unregisteredProgramOnly === true && staysInProject() && unattendedTextStaysHere();
    // The isolation lets a program write in the whole workspace, so a stage with narrower write paths runs none.
    const buildRefused = !scheduleProgram
      // A program joined with a command that has no plan, such as `tee`.
      ? scheduleCommand && workPlan === undefined && shellShape?.ok === true && shellShape.commands.length > 1 && parsed?.analysis.ok === true && !readCommandLineText(parsed.analysis.program).actsElsewhere
        && shellShape.commands.some(({ argv }) => argv.every(word => word !== undefined) && planWorkCommand(argv, argv, workDialect, false)?.unknown === true) ? {} : context.buildRefused
      : unattended !== undefined && !unattended.envelope.writePaths.includes("**") ? { writePaths: unattended.envelope.writePaths }
      // Each other part of the line must be one that runs by itself in this mode, as the table has it.
      : hasTransfer(workPlan, workDialect) || !onlyRunsAndTransfers(workPlan, workDialect, ([name]) => this.modeFor(context) !== "strict"
        && (name === "mkdir" || context.floorSetAside !== true || onlyFileReads(context.content))) ? {} : undefined;
    const scheduleWork = scheduleProgram && buildRefused === undefined;
    // Isolated project work: unknown programs, and files moved or copied, inside the project (owner decisions 2026-12-25 and 2026-12-31).
    // A helper of the person's conversation follows its rules; the helpers of schedules, templates and other computers do not speak for the person.
    const containedProjectWork = commandLineWork || scheduleWork || (isolatedRootCommand || isolatedCommand && context.content?.speaks === "person") && (attendedCommand || literalCommandHere && (isOwnComputerJob(context.remoteControllerAuthority) || isOwnersConnection(context.remoteControllerAuthority))) && !routineTurn && !approvalUnavailable &&
      // With a person here Allow answers project work after content from outside as Default does; the command-line run has its own conditions above.
      (this.modeFor(context) !== "allow" || context.floorSetAside === true && context.start?.commandLineAllow !== true) &&
      workPlan !== undefined && !shellPaths?.otherGitVariables &&
      (shellSignals?.unregisteredProgramOnly === true || shellSignals?.outcome === "static-complete" && hasTransfer(workPlan, workDialect)) &&
      // After a file read, a part that edits files keeps the question it has on its own.
      (context.trustOrigin !== "file-content" || onlyRunsAndTransfers(workPlan, workDialect)) && staysInProject();
    // Owner answer 2027-01-01: everyday git runs in Allow with nobody here in isolation too. What needs the server or the author's name Ave runs itself, where it can read that part.
    const gitProgram = toolName === "bash" ? parsed?.analysis.ok ? parsed.analysis.program : undefined : shownPlan;
    // Everyday git runs in Allow with nobody there, in a run that a schedule started as well.
    const isolatedGitWork = (isolatedRootCommand || confinedRootCommand && context.content?.speaks === "schedule") && headlessShellExecution && everydayGit.allowed && gitProgram !== undefined
      && (shellPaths?.gitWorkOnly === true || powerShellPaths?.gitWorkOnly === true) && (isLocalGit(gitProgram) || context.unattendedGit?.line !== undefined);
    const unresolvedPath = !(isolatedGitWork && context.unattendedGit?.line !== undefined) && (shellPaths?.unproven != null && !commandLineWork || powerShellPaths?.unproven === true && !containedProjectWork && !isolatedGitWork);
    const shellDestructive = ruleSubject !== undefined && !commandLineWork && !isolatedGitWork && Boolean((floorInput?.destructive ?? isDestructiveShellText(ruleSubject.command)) || (shellShape?.ok && shellShape.commands.some((leaf) => {
      const wrapped = wrapperCommand(leaf.argv);
      const argv = wrapped.ordinaryAsk === undefined && wrapped.code === undefined && wrapped.candidateRange === undefined && !wrapped.runtimeArgv && !wrapped.nestedDialect ? leaf.argv.slice(wrapped.index) : leaf.argv;
      return isDestructiveShellArgv(argv) || noReusableRuleReason(argv.map((arg) => arg ?? "")) !== null && !(containedProjectWork && isPlainTransfer(argv.map((arg) => arg ?? ""), workDialect));
    })));
    // The command the person already allowed for the conversation passes after any file, page or extension; a new one is not offered the choice there.
    const conversationSubject = (conversationEligible || conversationCommand && context.conversationAnswers !== undefined && context.trustOrigin === "file-content") && (context.disposableSubstrate === undefined || brokerGuestRoute)
      ? sha256Hex(exactCanonicalStringify({
      kind: "shell-conversation", toolName, dialect: requestedRuleSubject.dialect, command, cwd: conversationCwd,
      route: { plan: context.hostShellExecutionPlan?.identity ?? null, sandboxed: shellExecution.runsSandboxed,
        broker: brokerGuestRoute ? { workloadId: context.disposableSubstrate?.id, cwd: context.guestCwd } : null,
        disposable: context.disposableShellRoute === true },
    })) : undefined;
    const shellConversationGranted = conversationSubject !== undefined && context.sessionId !== undefined && [context.sessionId, ...(context.conversationAnswers?.sessionIds() ?? [])]
      .some((id) => this.holdsShellConversationGrant(id, conversationSubject, context.remoteControllerAuthority));
    const shellConversationSubject = conversationEligible || shellConversationGranted ? conversationSubject : undefined;
    const inApprovedProject = conversationEligible && insideApprovedRoot(conversationCwd, context.approvedRoots ?? []);
    const stageWorktreeRead = hostReadProven && hostPlan && ruleSubject?.cwd !== undefined && command !== undefined
      && hasVerifiedHostRead(context.verifiedShellCommand, { command, dialect: ruleSubject.dialect, cwd: ruleSubject.cwd }, hostPlan, true);
    const inApprovedStage = stageWorktreeRead && conversationEligible && ownStagePath(conversationCwd)
      && insideApprovedRoot(conversationCwd, context.approvedRoots ?? [], true);
    const verifiedHostRead = hostReadProven && (stageWorktreeRead ? inApprovedStage : hostPlan?.platform !== "win32" || inApprovedProject);
    // Not the folder of the call itself: that one is judged here.
    const inGitProject = context.invocationCwd === undefined ? () => false : createProjectMembership(context.invocationCwd);
    const gitReadsElsewhere = headless && (shellPaths?.projectGitRead || powerShellPaths?.projectGitRead)
      // The folder the command starts in is a place like any it names.
      && (analysisCwd === undefined || !inGitProject(cwdIdentity?.realpath ?? analysisCwd)
        || [...(shellPaths?.paths ?? []), ...(powerShellPaths?.paths ?? [])].some((path) => !inGitProject(path.lexical) || !inGitProject(path.canonical)));
    // Only on a computer whose isolation is off. A PowerShell profile could give `git` another meaning, as for a saved rule without a person.
    const gitWorkOnly = everydayGit.allowed && hostPlan?.requestedSandbox === false && !gitReadsElsewhere && (shellPaths?.gitWorkOnly === true || powerShellPaths?.gitWorkOnly === true
      && isPowerShellStartupPinned(hostPlan?.platform ?? process.platform, hostPlan));
    // PowerShell aliases can be redefined by a profile. The literal proof requires pinned startup.
    const pinnedPowerShellRead = parsedPowerShell !== undefined &&
      isPowerShellStartupPinned(hostPlan?.platform ?? process.platform, hostPlan) && isLiteralPowerShellPwdOrEcho(parsedPowerShell);
    const inProjectReadOnly = (toolName === "bash" && gitBashVerifiedHost && verifiedHostRead === true)
      || inApprovedProject && command !== undefined && (toolName === "bash"
        ? (shellExecution.environmentSnapshot !== undefined || shellExecution.runsSandboxed)
          && isLiteralPwdOrEcho(command, shellExecution.environmentSnapshot ?? {})
        : pinnedPowerShellRead);
    const headlessPinnedRead = this.modeFor(context) === "strict" && headlessShellExecution && toolName === "powershell" &&
      requestedRuleSubject?.hostTerminal === undefined && requestedRuleSubject?.dialect === "powershell" &&
      requestedRuleSubject.cwd !== undefined && conversationCwd !== undefined && containedShellRoot !== undefined &&
      !headlessTargetBlocked && !readsBeyondProject && isConfinedHostShellExecution(hostPlan, context.disposableSubstrate) && pinnedPowerShellRead &&
      insideApprovedRoot(requestedRuleSubject.cwd, context.approvedRoots ?? []) &&
      insideApprovedRoot(conversationCwd, context.approvedRoots ?? []);
    const powerShellReads = isolatedPowerShell && parsedPowerShell !== undefined && !analysisLimited && !ruleProofLimited && !powerShellPaths?.unproven
      ? powerShellOnlyReads(parsedPowerShell, (argv) => isReadOnlyCommand(argv.map(shellQuote).join(" "), undefined, "powershell")) : undefined;
    // `rg foo ../docs > out.txt` is the same reading beside a file of the project.
    const readsIntoProject = powerShellReads?.writes === true && context.invocationCwd !== undefined
      && powerShellPaths?.paths.every((path) => path.effect === "read" || isPlainProjectPath(path, createProjectMembership(context.invocationCwd ?? ""))) === true;
    const readOnlyProven = context.shellReadOnlyProven ?? (!shellPaths?.otherGitVariables && (headlessPinnedRead || powerShellReads?.writes === false ||
      (command !== undefined && !analysisLimited && !ruleProofLimited && isReadOnlyCommand(command, parsed, ruleSubject?.kind === "shell" ? ruleSubject.dialect : "bash"))));
    // The tree has one row for reading outside the project: a command that only reads gets the answer of read_file. A job from the owner's other
    // computer and a template stage keep to their folder.
    headlessTargetBlocked ||= readsProtected && !readOnlyProven || readsBeyondProject && (!readOnlyProven || unattended !== undefined || turnPolicy?.unattendedStage === true
      || isOwnComputerJob(context.remoteControllerAuthority));
    const request: PermissionDecisionRequest = {
      ...(shellConversationSubject === undefined ? {} : { shellConversationSubject,
        ...(shellConversationGranted ? { shellConversationGranted: true as const } : {}) }),
      ...(inProjectReadOnly ? { inProjectReadOnly: true as const } : {}),
      ...(nativeShell && command !== undefined && /^mkdir(?: -p)?(?: [\w./][\w./-]*)+$/u.test(command) ? { onlyMakesFolders: true as const } : {}),
      ...(askRuleSubject === undefined ? {} : { askRuleSubject,
        ...(context.sessionId !== undefined && this.holdersFor(context.sessionId, context.remoteControllerAuthority).some((holder) => this.sessionRules.get(holder)?.askSubjects.has(askRuleSubject)) ? { askRuleGranted: true as const } : {}) }),
      ruleAnalysisAsk,
      sessionId: context.sessionId,
      tool: { name: toolName, source, kind: source === "mcp" && !mediatedConnection ? "mcp" : context.fileWritePolicy ? "file-write" : effectKind, readOnlyHint: context.mcpReadOnlyHint },
      ...(context.ownExtensionPage ? { ownExtensionPage: true as const } : {}),
      // "새 네트워크 접속은 거절한다": Allow does not answer for it there, a rule or a grant still does.
      mode: context.start?.commandLineAllow && toolName === "sandbox_network" && approvalUnavailable ? "strict" : this.modeFor(context),
      rationaleAvailable: !unattended && context.rationaleAvailable === true,
      ...(unattended ? {
        unattended, unattendedEffect: context.unattendedInvokedEffect,
        unattendedInputSummary: JSON.stringify(context.unattendedCallInput),
        unattendedNetwork: context.unattendedNetwork,
        unattendedCommand: shellShape?.ok && shellShape.hidden.length === 0
          ? shellShape.commands.map(leaf => leaf.raw)
          : command !== undefined && unattendedPowerShell?.ok && unattendedPowerShell.opaque === null && unattendedPowerShell.commands.length === 1
            ? [command] : undefined,
      } : {}),
      headless, ownerAway: startedOnCommandLine(context.start), ...(routineTurn ? { routineTurn: true as const } : {}),
      ...(gitBashHost && headless && exactRulePassesUnsandboxedShellAsk(hostPlan)
        ? { headlessGitBashHost: true as const } : {}),
      paths: [...(context.paths ?? []), ...(shellPaths?.paths ?? []), ...(powerShellPaths?.paths ?? [])].map(({ lexical, canonical, runtimePath, effect }) => ({
        lexical, canonical, effect, ...(runtimePath === undefined ? {} : { runtimePath }),
      })),
      admissionDenial, floor, exfiltration, rules, secretRead, ...(sendAlone ? { sendAlone: true as const } : {}), manualRerun: context.manualRerun,
      ...(shellAnalysisLimited ? { shellAnalysisLimited: true as const } : {}),
      ...(floor?.code === "critical-delete" && floor.target !== undefined ? { pathFacts: { ...pathFacts, deletedRoot: floor.target } }
        : Object.keys(pathFacts).length > 0 ? { pathFacts } : {}),
      ...(floorSessionEligible ? { floorSessionEligible: true as const } : {}),
      ...(context.conversationOffered && floor?.code === "other-principal" ? { conversationOffered: true as const } : {}),
      ...(shadowedFloor === undefined ? {} : { competingFloor: shadowedFloor }),
      ...(context.fileWritePolicy || headlessProjectEdit ? { fileWrite: {
        insideProject: context.fileWritePolicy?.insideProject === true, checkpointAvailable: context.fileWritePolicy?.checkpointAvailable === true,
        directoryApproved: context.fileWritePolicy?.directoryApproved,
        ...(headlessProjectEdit || scheduleGrant ? { headlessEdit: { targetEligible: headlessEditTargetEligible, projectGrant: standingProjectGrant,
          ...(scheduleGrant ? { restorable: true as const } : {}),
          ...(standingApprovalGeneration === undefined ? {} : { approvalGeneration: standingApprovalGeneration }),
        } } : {}) } } : {}),
      ...(category === "shell" ? { shell: { sandboxed: shellExecution.runsSandboxed, readOnlyProven, ...(containedProjectWork ? { projectWork: true as const } : {}), ...(buildRefused ? { buildRefused } : {}), ...(getsOwnAddress ? { getsOwnAddress } : {}), ...(transfersByMode ? { transfersByMode: true as const } : {}), unproven: shellAnalysisLimited || ruleProofLimited && !commandLineWork || unresolvedPath || !hostBoundWriteTargets && !readOnlyProven && !readsIntoProject && !containedProjectWork && !isolatedGitWork && (shellSignals?.outcome === "unproven" || shellSignals?.outcome === "visible-floor" && (shellSignals.ordinaryAsk !== undefined || sendsProjectFile) || Boolean(shellShape?.ok ? shellShape.ordinaryAsk : shellShape?.reason)), destructive: shellDestructive, escalated: context.shellEscalated, ...(unresolvedPath ? { unresolvedPath: true as const } : {}), ...(headlessTargetBlocked ? { headlessTargetBlocked: true as const } : {}), ...(headlessShellExecution ? { headlessExecution: true as const } : {}), ...(ordinaryHost ? { ordinaryHost: true as const } : {}), ...(gitWorkOnly ? { gitWorkOnly: true as const } : {}), ...(verifiedHostRead ? { verifiedHostRead: true as const } : {}) } } : {}),
    };
    const captured = this.capturePermission(request, context);
    if (!requestedRuleSubject) return captured;
    captured.onIssue = (result) => {
      if (result.decision === "allow" && result.reasonCode === "floor-session-allow" && requestedRuleSubject?.cwd !== undefined && context.hostShellExecutionPlan !== undefined) {
        issuedFloorSessionDecisions.set(result, Object.freeze({ toolName, dialect: requestedRuleSubject.dialect, command: requestedRuleSubject.command, cwd: requestedRuleSubject.cwd,
          planIdentity: context.hostShellExecutionPlan.identity, issuer: this, policyEpoch: this.getPolicyEpoch() }));
      }
      if (result.decision === "allow" && (result.reasonCode === SHELL_CONVERSATION_REASON_CODE || result.reasonCode === IN_PROJECT_READ_ONLY_REASON_CODE ||
          inProjectReadOnly && result.reasonCode === VERIFIED_HOST_READ_REASON_CODE) &&
          requestedRuleSubject?.cwd !== undefined && context.hostShellExecutionPlan !== undefined) {
        issuedFloorSessionDecisions.set(result, Object.freeze({ toolName, dialect: requestedRuleSubject.dialect, command: requestedRuleSubject.command, cwd: requestedRuleSubject.cwd,
          planIdentity: context.hostShellExecutionPlan.identity, issuer: this, policyEpoch: this.getPolicyEpoch(),
          kind: result.reasonCode === SHELL_CONVERSATION_REASON_CODE ? "conversation" as const : "in-project-read-only" as const }));
      }
      if (result.decision === "allow" && result.reasonCode === HEADLESS_HOST_RULE_REASON_CODE && requestedRuleSubject?.cwd !== undefined && savedHostProof && hostPlan) {
        issuedShellAllowRuleDecisions.set(result, Object.freeze({
          toolName, dialect: requestedRuleSubject.dialect, command: requestedRuleSubject.command, cwd: requestedRuleSubject.cwd,
          ...savedHostProof, issuer: this, policyEpoch: this.getPolicyEpoch(), headlessPlan: hostPlan,
        }));
      }
      if (result.decision === "allow" && (result.reasonCode === EXACT_HOST_RULE_REASON_CODE || result.reasonCode === GIT_BASH_HOST_RULE_REASON_CODE) && requestedRuleSubject?.cwd !== undefined && exactHostRuleProof && context.hostShellExecutionPlan !== undefined) {
        issuedShellAllowRuleDecisions.set(result, Object.freeze({ toolName, dialect: requestedRuleSubject.dialect, command: requestedRuleSubject.command, cwd: requestedRuleSubject.cwd, ...exactHostRuleProof, issuer: this, policyEpoch: this.getPolicyEpoch(), floorPlanIdentity: context.hostShellExecutionPlan.identity }));
      }
      if (result.decision === "allow" && result.reasonCode === "rule-allow" && context.hostShellExecutionPlan?.executionRequest === "host" && requestedRuleSubject?.cwd !== undefined && cwdIdentity && this.userRulesVersion && this.userRulesVersion.withheld !== true && projectPolicyVersion && projectPolicyVersion.withheld !== true && isPersistedPolicyVersionCurrent(this.userRulesVersion) && isPersistedPolicyVersionCurrent(projectPolicyVersion)) {
        issuedShellAllowRuleDecisions.set(result, Object.freeze({ toolName, dialect: requestedRuleSubject.dialect, command: requestedRuleSubject.command, cwd: requestedRuleSubject.cwd, cwdIdentity, issuer: this, policyEpoch: this.getPolicyEpoch(), persistedPolicyVersions: Object.freeze([this.userRulesVersion, projectPolicyVersion]) }));
      }
    };
    return captured;
  }

  // Dispatch review evidence; the decision pipeline owns its permission outcome.
  async dispatchReviewer(
    toolName: string,
    input: ReviewerDispatchInput,
    routineScope?: Record<string, unknown>,
    options?: { lane?: ReviewerLane; abortSignal?: AbortSignal; purpose?: "approval-scope" },
  ): Promise<ReviewerDispatchResult> {
    const permission = input.permissionDecision as PermissionCheckResult | undefined;
    const issued = permission === undefined ? undefined : this.pipelineRequests.get(permission);
    const logicalSurface = issued?.request.userOwnedSurface?.choice === "auto";
    const settingsError = this.reviewerReconfiguration ||
      (logicalSurface && !this.reviewerDisabled && this.reviewerFollowsChat && this.isChatRuntimeReviewerHeld())
      ? REVIEWER_RECONFIGURATION_ERROR
      : this.refreshReviewerSettingsError();
    if (settingsError !== undefined) {
      return { verdict: { level: "high", reason: settingsError }, outcome: "error", cacheReason: "miss-not-found",
        judge: { judged: true, mode: "active", decision: options?.lane === "headless" ? "deny" : "ask", applied: true, source: "fallback", fallback: "error", rationale: settingsError, breakerTripped: false } };
    }
    if (issued?.request.unattended && !this.judgeDeps) {
      return { verdict: { level: "high", reason: "Automatic review is unavailable." }, outcome: "unavailable",
        cacheReason: "miss-not-found", judge: { judged: false, skip: "judge-off" } };
    }
    let verifiedSurfaceReview = false;
    if (logicalSurface) {
      const prepared = this.preparePipeline(issued.request, issued.hostTerminalContext);
      const current = windowsQueryCore()
        ? this.revalidateNative(permission, prepared.request, prepared.hostTerminalContext)
        : this.pipelineResult(issued.request, issued.hostTerminalContext);
      const currentRequest = this.pipelineRequests.get(current)!.request;
      this.pipelineRequests.delete(current);
      if (!current.reviewer || current.reasonCode !== "user-owned-surface-review") {
        return { verdict: { level: "high", reason: current.reason }, outcome: "unavailable", cacheReason: "miss-not-found",
          judge: { judged: false, skip: "rule-decided" } };
      }
      if (currentRequest.tool.name !== toolName || currentRequest.tool.source !== input.source || currentRequest.sessionId !== input.sessionId || !input.invocationId?.trim()) throw new JudgeContractError("Logical review requires its issued surface action");
      if (!this.reviewerDisabled) return this.dispatchSurfaceReviewer(currentRequest, issued.hostTerminalContext!, input, options?.abortSignal);
      verifiedSurfaceReview = true;
    }
    if (permission?.pipelineRequest?.userOwnedSurface && !verifiedSurfaceReview) throw new JudgeContractError("Logical review requires an issued surface request");
    const lane = (options?.lane ?? input.permissionDecision?.reviewer?.route) === "headless" ? "headless" : "foreground";
    let judged: Awaited<ReturnType<PermissionManager["dispatchJudge"]>>;
    try {
      judged = await this.dispatchJudge(toolName, input, lane, options?.abortSignal, {
        routineScope, ...(verifiedSurfaceReview ? { logicalSurface: true as const } : {}), ...(options?.purpose === "approval-scope" ? { baseline: true as const, scopeAssessment: true as const } : {}),
      });
    } catch (error) {
      const aborted = options?.abortSignal?.aborted === true;
      if (!issued?.request.unattended && (!aborted || error instanceof JudgeContractError)) throw error;
      // A caller stop is terminal, never a classifier block or a cached grant.
      const reason = aborted ? "reviewer cancelled by caller" : "Automatic review failed.";
      return {
        verdict: { level: "high", reason }, outcome: "error", cacheReason: "miss-not-found",
        judge: { judged: true, mode: "active", decision: "deny", applied: true,
          source: "fallback", fallback: "error", rationale: reason, breakerTripped: false },
      };
    }
    const requestIdentity = input.rationaleAvailable === true && issued?.request.rationaleAvailable === true ? { requestId: input.invocationId } : {};
    if (judged.baseline) return { ...judged.baseline, ...requestIdentity };
    return { ...reviewerResultForJudge(judged), ...requestIdentity };
  }

  private async dispatchSurfaceReviewer(request: PermissionDecisionRequest, context: HostTerminalPermissionContext, input: ReviewerDispatchInput, signal?: AbortSignal): Promise<ReviewerDispatchResult> {
    const finish = (consistent: boolean, reason: string, outcome: ReviewerDispatchOutcome): ReviewerDispatchResult => {
      const breakerTripped = outcome === "fresh" ? this.judgeBreaker.record(this.judgeBreakerSession(input.sessionId!), consistent ? "allow" : "ask", input.invocationId) : false;
      const pause = this.getAutomatedApprovalPauseReason(input.sessionId);
      return { verdict: { level: consistent ? "low" : "high", reason }, outcome, cacheReason: "miss-not-found",
        judge: { judged: true, mode: "active", decision: consistent ? "allow" : "ask", applied: true, source: "judge", rationale: reason, breakerTripped, ...(pause ? { pause } : {}) } };
    };
    if (!input.conversationContext?.recentUserMessage?.trim()) return finish(false, "The user request is missing.", "unavailable");
    if (!input.conversationContext.currentTaskStep?.trim()) return finish(false, "The current task step is missing.", "unavailable");
    const reviewer = this.surfaceReviewer;
    if (!reviewer || this.reviewerDisabled || this.reviewerUnavailableReason) return finish(false, "Logical consistency review is unavailable.", "unavailable");
    const reviewInput: UserOwnedSurfaceReviewInput = {
      surface: request.userOwnedSurface!.kind, toolName: request.tool.name, userRequest: input.conversationContext.recentUserMessage,
      currentTaskStep: input.conversationContext.currentTaskStep,
      target: context.hostTerminalTurn ? { shell: context.hostTerminalTurn.shell, cwd: context.hostTerminalTurn.physicalCwd, tabId: context.hostTerminalTurn.tabId } : { ...context.userOwnedBrowser },
      action: input.finalInput,
    };
    const outcome = await runWithCeiling(innerSignal => reviewer(reviewInput, innerSignal), TOOL_TIMEOUT_POLICY.reviewerHttpTimeoutMs, signal, "Logical consistency review");
    if (signal?.aborted) throw signal.reason;
    if (!outcome.ok) return finish(false, "Logical consistency review could not confirm the action.", outcome.reason === "ceiling" ? "timeout" : outcome.error instanceof UserOwnedSurfaceReviewError ? "malformed" : "error");
    const result = outcome.value;
    if (!result || typeof result.consistent !== "boolean" || typeof result.reason !== "string" || !result.reason.trim() || result.reason.length > 200) return finish(false, "Logical consistency review returned invalid output.", "malformed");
    return finish(result.consistent, result.reason, "fresh");
  }

  private async assessReviewer(
    toolName: string,
    input: ReviewerDispatchInput,
    routineScope: Record<string, unknown> | undefined,
    options: { abortSignal?: AbortSignal; tracingClassifier: TracingRiskClassifier | null; verdictCacheEnabled: boolean; cacheScope?: Record<string, unknown>; stageOwnModel?: boolean },
  ): Promise<ReviewerAssessmentResult> {
    // Freeze the canonical scope before review can await; the same path grades raw arguments and later appears on the exact remembered-allow card.
    const workingDirectory = input.executionCwd === undefined
      ? undefined : captureApprovalWorkingDirectory(input.executionCwd);
    const readSandboxCacheState = (): ReviewerSandboxCacheState =>
      resolveReviewerSandboxCacheState(
        input.source, toolName, input.mcpServerId, input.workerId,
        input.pluginId, input.hostShellExecutionPlan, input.disposableSubstrate,
      );
    let sandboxCacheState = readSandboxCacheState();
    const generation = input.permissionDecision?.pipelineRequest && unattendedGenerationTool(input.permissionDecision.pipelineRequest);
    const unattendedGeneration = generation && { effect: generation.effect, dataSent: generation.dataSent };
    const buildReviewerContext = (
      reviewerSandboxState: ReviewerSandboxCacheState = sandboxCacheState,
    ): ToolInvocationContext => ({
      toolName, source: input.source, category: input.category,
      pathFields: input.pathFields, trustOrigin: input.trustOrigin,
      finalInput: input.finalInput,
      executionCwd: workingDirectory?.path ?? input.executionCwd,
      allowedDirectories: input.allowedDirectories,
      sensitivePathsAdjacent: input.sensitivePathsAdjacent,
      sandboxCapability: reviewerSandboxState.capability,
      ...(input.permissionDecision ? { permissionReason: input.permissionDecision.reason } : {}),
      ...(unattendedGeneration ? { unattendedGeneration } : {}),
      ...(input.conversationContext ? { conversationContext: input.conversationContext } : {}),
      ...(input.ownerPluginSandboxRoot !== undefined ? { ownerPluginSandboxRoot: input.ownerPluginSandboxRoot } : {}),
    });
    const approvalBasisFor = (ruleVerdict: RiskVerdict["level"], outcome: ReviewerDispatchOutcome): ReviewerApprovalBasis | undefined => {
      if (workingDirectory === undefined) return undefined;
      const basis = Object.freeze({
        ruleVerdict, outcome, workingDirectory,
        requestIdentity: canonicalStringify({
          toolName, args: input.finalInput, source: input.source,
          category: input.category, trustOrigin: input.trustOrigin,
          approvalCacheKey: input.approvalCacheKey, executionCwd: input.executionCwd,
        }),
      });
      issuedApprovalBases.add(basis);
      return basis;
    };
    // Only a judge stage configured with its own model may run while the reviewer's model is unavailable. A model-less stage also supplies a tracing classifier (when a hook redacted its view), but that classifier is the reviewer's own, so it is refused like the reviewer.
    if (this.reviewerDisabled || (this.reviewerUnavailableReason !== undefined && options?.stageOwnModel !== true)) {
      return {
        verdict: { level: "high", reason: this.reviewerUnavailableReason ?? "Permission reviewer is disabled" },
        cacheReason: "miss-not-found",
        outcome: "unavailable",
        approvalBasis: approvalBasisFor(new RuleBasedRiskClassifier().classify(buildReviewerContext()).level, "unavailable"),
      };
    }
    if (!options.tracingClassifier || !this.verdictCache) {
      return {
        verdict: { level: "high", reason: "Reviewer is unavailable" },
        cacheReason: "miss-not-found",
        outcome: "unavailable",
        approvalBasis: approvalBasisFor(new RuleBasedRiskClassifier().classify(buildReviewerContext()).level, "unavailable"),
      };
    }
    const cache = this.verdictCache!;
    const cacheIdentityInput = input.cacheIdentityInput ?? input.finalInput;
    const hostShellExecutionPlanAudit = input.hostShellExecutionPlan === undefined
      ? undefined
      : getHostShellExecutionPlanAuditProjection(input.hostShellExecutionPlan);

    const lookupKey = {
      toolName,
      source: input.source,
      category: input.category,
      pathFields: input.pathFields,
      trustOrigin: input.trustOrigin,
      approvalCacheKey: input.approvalCacheKey,
      conversationContext: input.conversationContext,
      finalInput: cacheIdentityInput,
      // the owning plugin's sandbox root participates in cache identity. A future change (plugin renamed/reinstalled) invalidates the auto-LOW verdict that now DEPENDS on it. v6: the untrusted `writesToOwnSandbox` self-claim no longer participates.
      ownerPluginSandboxRoot: input.ownerPluginSandboxRoot,
      mcpServerId: input.mcpServerId,
      pluginId: input.pluginId,
      workerId: input.workerId,
      hostShellExecutionPlan: hostShellExecutionPlanAudit,
    };
    // User-approval memory hit Check the user-approval store before consulting the LLM classifier. A memory hit for a non-revoked approval bypasses the LLM call and returns the rule-based verdict directly (composition rule still applies — sandbox/context quality can only raise, not lower). HIGH-verdict approvals are intentionally included: if the user already justified a HIGH action this session, re-running the LLM is wasteful. Built outside the storage catch: a key without its identity mode is an internal contract violation and must surface, not read as a miss.
    const userApprovalIdentity = approvalCacheKeyIdentity(input.approvalCacheKey, input.approvalMemory);
    const userApprovalArgs = canonicalStringify(cacheIdentityInput);
    const rememberedDecision = input.permissionDecision?.pipelineRequest?.unattended ? null : await lookupApproval(
      toolName,
      userApprovalArgs,
      input.source,
      input.trustOrigin,
      userApprovalIdentity,
      input.executionCwd,
      input.sessionId,
    ).catch((error: unknown) => {
      rethrowLocalityFailure(error);
      return null;
    });
    // Only a decision made on exactly these arguments short-circuits review
    // here. A target-wide hit on other arguments is classified as a fresh
    // request; the foreground memory skip may reuse it only after that review.
    const userApproval = rememberedDecision && isExactArgsDecision(rememberedDecision, userApprovalArgs, toolName)
      ? rememberedDecision
      : null;

    // Sample live confinement and rebuild the provider's exact view before accepting cached provider output.
    sandboxCacheState = readSandboxCacheState();
    const reviewerContext = process.platform === "win32" ? buildReviewerContext() : undefined;
    const preparedReview = reviewerContext !== undefined && userApproval?.verdictAtApproval == null
      ? options.tracingClassifier.prepareWindowsReview?.(reviewerContext)
      : undefined;
    const providerPromptHash = preparedReview?.providerPrompt === undefined
      ? undefined : createHash("sha256").update(preparedReview.providerPrompt).digest("hex");
    const buildCacheContext = (sandboxCacheState: ReviewerSandboxCacheState) => {
      const sandboxScope = sandboxCacheState.capability;
      return {
        allowedDirectories: input.allowedDirectories,
        scope: {
          ...(routineScope ?? {}),
          ...(input.permissionDecision?.pipelineRequest?.unattended ? { unattended: { generation: unattendedGeneration ?? null } } : {}),
          reviewer: options?.cacheScope ?? this.reviewerCacheScope,
          reviewerFrameworkVersion: PERMISSION_REVIEWER_FRAMEWORK_VERSION,
          reviewerOutcomeContractVersion: 1,
          sandboxKind: sandboxScope.kind,
          sandboxConfidence: sandboxScope.confidence,
          hostShellExecutionPlan: sandboxCacheState.hostShellExecutionPlan ?? null,
          ...(preparedReview === undefined ? {} : { providerPromptHash: providerPromptHash ?? null }),
        },
        sandboxWrapState: sandboxCacheState,
      };
    };

    // Include the sandbox capability in the cache scope so a change to OS isolation invalidates stale verdicts produced under different sandbox assumptions. Capture this live state immediately before cache lookup: no await may sit between wrap-state sampling and cache lookup, or a worker un-wrap could replay a verdict relaxed under stale confinement.
    const cacheCtx = options.verdictCacheEnabled ? buildCacheContext(sandboxCacheState) : undefined;
    const cacheResult = cacheCtx === undefined ? undefined : cache.lookup(lookupKey, cacheCtx);
    let verdict: RiskVerdict;
    let ruleVerdictForAudit: RiskVerdict["level"] | null = null;
    let llmVerdictForAudit: RiskVerdict["level"] | null = null;
    let userApprovalUsed: {
      memoryHit: boolean;
      nlJustification: string | null;
      verdictAtApproval: UserApprovalVerdict | null;
    } | null = null;
    let outcome: ReviewerDispatchOutcome = "fresh";
    let sandboxStateForAudit = sandboxCacheState;
    // A null approval-time verdict means lost provenance, never medium or the current rule risk. Treat it as a miss and re-prompt so risk cannot downgrade and audit cannot invent a prior assessment.
    if (userApproval && userApproval.verdictAtApproval == null) {
      // Structured marker as 2nd arg keeps tests stable across i18n / wording changes. The human-readable first arg stays for existing log readers.
      console.warn(
        `[permission] legacy entry without verdictAtApproval — rejecting memory hit, forcing fresh approval (tool=${toolName}, scope=${userApproval.scope})`,
        { event: "legacy-null-verdict", toolName, scope: userApproval.scope },
      );
    }
    if (userApproval && userApproval.verdictAtApproval != null) {
      // Memory hit — use the rule-based verdict (cheaper + consistent). We still run the rule classifier to get a fresh verdict; we just skip the LLM call. The max(rule, stored) composition would allow the LLM to downgrade — rule-only is the safe choice here.
      const ctx = buildReviewerContext();
      // Use the rule-based classifier for fast sync classification (no LLM call). Take max(ruleVerdict, verdictAtApproval) so a stored HIGH approval cannot be silently downgraded if the rule classifier now returns LOW/MEDIUM.
      const ruleClassifier = new RuleBasedRiskClassifier();
      const ruleVerdict = ruleClassifier.classify(ctx);
      ruleVerdictForAudit = ruleVerdict.level;
      // Narrowed above: the outer `userApproval.verdictAtApproval != null` gate guarantees a concrete verdict literal here.
      const storedLevel: UserApprovalVerdict = userApproval.riskCeilingAtApproval ?? userApproval.verdictAtApproval;
      verdict = maxVerdict(ruleVerdict, { level: storedLevel, reason: `stored approval verdict at approval time` });
      userApprovalUsed = {
        memoryHit: true,
        nlJustification: userApproval.nlJustification,
        verdictAtApproval: userApproval.verdictAtApproval,
      };
      outcome = "approval-memory";
      // Disclose the memory-hit auto-approve to the renderer + log. verdictAtApproval is non-null inside this branch — the outer gate `userApproval.verdictAtApproval != null` rejects legacy entries above, so the concrete literal passes straight through to UserApprovalHitPayload (non-null per SOT).
      this.discloseUserApprovalHit({
        toolName,
        scope: userApproval.scope,
        verdictAtApproval: userApproval.verdictAtApproval,
      });
    } else if ((!preparedReview || providerPromptHash !== undefined) && cacheResult?.hit && cacheResult.verdict) {
      const ruleVerdict = preparedReview?.ruleVerdict ?? new RuleBasedRiskClassifier().classify(reviewerContext ?? buildReviewerContext());
      ruleVerdictForAudit = ruleVerdict.level;
      verdict = preparedReview ? maxVerdict(ruleVerdict, cacheResult.verdict) : cacheResult.verdict;
      outcome = "cache";
    } else {
      const ctx = reviewerContext ?? buildReviewerContext();
      try {
        const reviewOptions = { abortSignal: options.abortSignal };
        const trace = preparedReview
          ? await preparedReview.classify(reviewOptions)
          : await options.tracingClassifier.classifyWithTrace(ctx, reviewOptions);
        assertRiskClassificationTrace(trace);
        verdict = trace.finalVerdict;
        outcome = trace.outcome;
        ruleVerdictForAudit = trace.ruleVerdict.level;
        llmVerdictForAudit = trace.llmVerdict?.level ?? null;
        const postReviewSandboxState = readSandboxCacheState();
        if (options?.abortSignal?.aborted === true) {
          // Dispatcher/executor own the terminal abort result. Internally mark this non-success so an aborted fresh verdict cannot seed the cache.
          outcome = "error";
        } else if (!sameReviewerSandboxCacheState(sandboxCacheState, postReviewSandboxState)) {
          sandboxStateForAudit = postReviewSandboxState;
          const freshRuleVerdict = new RuleBasedRiskClassifier().classify(
            buildReviewerContext(postReviewSandboxState),
          );
          ruleVerdictForAudit = freshRuleVerdict.level;
          verdict = {
            level: "high",
            reason: "reviewer sandbox state changed during classification — fail-safe re-review required",
          };
          outcome = "sandbox-state-changed";
        } else {
          // Only a successful fresh classification may become a base-cache entry. malformed/error/timeout fallback verdicts remain fail-safe for this invocation and can never reappear as an eligible "cache" rationale outcome on the next call.
          const cacheVerdict = preparedReview ? (providerPromptHash === undefined ? null : trace.llmVerdict) : verdict;
          if (cacheCtx !== undefined && outcome === "fresh" && cacheVerdict !== null) {
            // The verdict cache is the one sink written BEFORE the common redaction point below, so it redacts its own copy. A cache hit then replays an already-masked reason.
            await cache.store(lookupKey, cacheCtx, redactVerdictReason(cacheVerdict));
          }
        }
      } catch (err) {
        rethrowLocalityFailure(err);
        if (err instanceof JudgeContractError) throw err;
        const message = errorMessage(err);
        verdict = { level: "high", reason: `reviewer error — ${message}` };
        outcome = "error";
        ruleVerdictForAudit = (preparedReview?.ruleVerdict ?? new RuleBasedRiskClassifier().classify(ctx)).level;
        llmVerdictForAudit = null;
      }
    }

    // Verdict reason redaction The classifier grades RAW input (see ReviewerDispatchInput.finalInput), so a classifier reason may echo argument text — and `reason` is display data: it is broadcast to the renderer as a permission-review event, recorded in the sandbox audit. The host does not trust a classifier to have redacted its own prose. Mask HERE, on the one path every sink downstream of this point shares. The verdict LEVEL, which is the only field any decision reads, is untouched.
    verdict = redactVerdictReason(verdict);

    logPermissionEvent("permission_reviewer_decision", {
      tool: permissionLogId(toolName), source: input.source, trustOrigin: input.trustOrigin,
      outcome, reviewerRisk: verdict.level, ruleRisk: ruleVerdictForAudit ?? verdict.level,
      modelRisk: llmVerdictForAudit ?? undefined, cacheReason: cacheResult?.reason ?? "miss-not-found",
      approvalMemoryHit: userApprovalUsed?.memoryHit,
      sandboxKind: sandboxStateForAudit.capability.kind,
    });

    return {
      verdict, outcome, approvalBasis: approvalBasisFor(ruleVerdictForAudit ?? verdict.level, outcome), cacheReason: cacheResult?.reason ?? "miss-not-found",
    };
  }

  resolveReviewerChoice(sessionId: string, invocationId: string, decision: "allow" | "deny"): void {
    this.judgeBreaker.record(this.judgeBreakerSession(sessionId), decision, invocationId);
  }

  async dispatchJudge(
    toolName: string,
    input: ReviewerDispatchInput,
    lane: JudgeLane,
    abortSignal?: AbortSignal,
    context?: { routineScope?: Record<string, unknown>; baseline?: true; scopeAssessment?: true; logicalSurface?: true },
  ): Promise<JudgeDispatchResult> {
    if (input.sessionId === undefined || input.sessionId.trim().length === 0) {
      throw new JudgeContractError("Automated permission review requires a session id");
    }
    if (typeof input.invocationId !== "string" || input.invocationId.trim().length === 0) {
      throw new JudgeContractError("Automated permission review requires an invocation id");
    }
    const wired = this.judgeDeps;
    if (!wired) throw new JudgeContractError("Permission judge is not wired");
    const baseline = context?.baseline === true || this.usesReviewerBaseline(input.category);
    const defaultStage = { provider: "builtin-llm" as const, id: "builtin-llm" };
    const deps: JudgeEngineDeps = baseline ? {
      budget: "classifier",
      settings: { ...DEFAULT_JUDGE_SETTINGS, chain: [defaultStage], mode: "active", categories: { shell: true, write: true, network: true } },
      chain: [{ settings: defaultStage, judge: new BuiltinLlmJudge(this.reviewerClassifier, this.reviewerModel) }],
      breaker: wired.breaker,
    } : wired;
    const reviewedRequest = input.permissionDecision ? this.pipelineRequests.get(input.permissionDecision as PermissionCheckResult)?.request : undefined;
    const policyEpoch = this.requestPolicyEpoch(reviewedRequest);
    const chatRuntimeGeneration = this.chatRuntimeReviewerGeneration;
    const followsChat = this.reviewFollowsChat(input.category, baseline);
    const policyChanged = () => this.requestPolicyEpoch(reviewedRequest) !== policyEpoch ||
      (followsChat && this.chatRuntimeReviewerGeneration !== chatRuntimeGeneration);
    const sandboxState = resolveReviewerSandboxCacheState(
      input.source, toolName, input.mcpServerId, input.workerId, input.pluginId,
      input.hostShellExecutionPlan, input.disposableSubstrate,
    );
    const generation = reviewedRequest && unattendedGenerationTool(reviewedRequest);
    const browserTabOrigin = input.approvalMemory?.kind === "key" && input.approvalMemory.scope.kind === "browser-origin"
      ? input.approvalMemory.scope.origin
      : undefined;
    const invocation: ToolInvocationContext = {
      toolName, source: input.source, category: input.category, pathFields: input.pathFields,
      trustOrigin: input.trustOrigin, finalInput: input.finalInput, executionCwd: input.executionCwd,
      allowedDirectories: input.allowedDirectories, sensitivePathsAdjacent: input.sensitivePathsAdjacent,
      sandboxCapability: sandboxState.capability,
      ...(input.permissionDecision ? { permissionReason: input.permissionDecision.reason } : {}),
      ...(generation ? { unattendedGeneration: { effect: generation.effect, dataSent: generation.dataSent } } : {}),
      ...(input.conversationContext ? { conversationContext: input.conversationContext } : {}),
      ...(input.ownerPluginSandboxRoot ? { ownerPluginSandboxRoot: input.ownerPluginSandboxRoot } : {}),
      ...(browserTabOrigin ? { browserTabOrigin } : {}),
    };
    const ruleVerdict = new RuleBasedRiskClassifier().classify(invocation);
    let reviewer: ReviewerAssessmentResult | undefined;
    let reviewerStageId: string | undefined;
    // Keep cache policy with the classifier selected for this dispatch.
    const reviewerVerdictCacheEnabled = this.reviewerVerdictCacheEnabled;
    const reviewerFollowsChat = this.reviewerFollowsChat;
    const chain = deps.chain.map((stage) => {
      const builtin = stage.judge;
      if (!(builtin instanceof BuiltinLlmJudge)) return stage;
      return { ...stage, judge: new BuiltinLlmJudge({
        classifyWithTrace: async (judgeInvocation, options) => {
          if (reviewerFollowsChat && stage.settings.model === undefined && this.isChatRuntimeReviewerHeld()) {
            reviewer = { verdict: { level: "high", reason: REVIEWER_RECONFIGURATION_ERROR }, outcome: "error", cacheReason: "miss-not-found" };
            reviewerStageId = stage.settings.id;
            throw new JudgeFailure("error", REVIEWER_RECONFIGURATION_ERROR);
          }
          // Hooks may hide values from a provider, but the approval identity and audit still describe the exact original call.
          const policyRedacted = judgeInvocation.finalInput !== invocation.finalInput;
          const result = await this.assessReviewer(toolName, {
            ...input, finalInput: judgeInvocation.finalInput,
            cacheIdentityInput: input.cacheIdentityInput ?? input.finalInput,
          }, context?.routineScope, {
            abortSignal: options?.abortSignal,
            tracingClassifier: builtin.getClassifier(),
            verdictCacheEnabled: reviewerVerdictCacheEnabled || stage.settings.model !== undefined,
            ...(stage.settings.model ? { stageOwnModel: true } : {}),
            ...(stage.settings.model || policyRedacted ? {
              cacheScope: {
                ...this.reviewerCacheScope,
                judgeModel: builtin.model,
                judgeTransport: builtin.cacheScope,
                ...(policyRedacted ? { judgeView: canonicalStringify(judgeInvocation.finalInput) } : {}),
              },
            } : {}),
          });
          const finalVerdict = baseline ? result.verdict : redactVerdictReason(maxVerdict(ruleVerdict, result.verdict));
          reviewer = { ...result, verdict: finalVerdict, ...(policyRedacted ? { approvalBasis: undefined } : {}) };
          reviewerStageId = stage.settings.id;
          return reviewerAssessmentTrace({ ...result, verdict: finalVerdict }, ruleVerdict);
        },
      }, builtin.model) };
    });
    const gate: JudgeGate = {
      priorDecision: "undecided", strictMode: context?.scopeAssessment !== true && context?.logicalSurface !== true && !unattendedLaneDecidesMode(reviewedRequest) &&
        (reviewedRequest?.mode ?? this.mode) === "strict",
      capabilityGrant: !baseline && input.category === "meta",
      reviewerBaseline: baseline,
    };
    const request: JudgeRequest = {
      invocationId: input.invocationId,
      deferDenialCounting: input.rationaleAvailable === true && reviewedRequest?.rationaleAvailable === true && !reviewedRequest.userOwnedSurface && context?.scopeAssessment !== true,
      sessionId: this.judgeBreakerSession(input.sessionId),
      lane, invocation,
      recentUserMessages: input.conversationContext?.recentUserMessage ? [input.conversationContext.recentUserMessage] : [],
      projectRoot: projectRulesLocation(dirname(this.permissionsFilePath), input.executionCwd).projectRoot,
      ruleVerdict, policy: { mode: reviewedRequest?.unattended ? "unattended-stage" : reviewedRequest?.mode ?? this.mode },
    };
    let outcome = await resolveJudge(gate, request, {
      ...deps,
      chain,
      hooks: {
        ...(deps.hooks?.beforeJudge ? { beforeJudge: deps.hooks.beforeJudge } : {}),
        afterJudge: async (verdict, request) => {
          const hookResult = deps.hooks?.afterJudge ? await deps.hooks.afterJudge(verdict, request) : verdict.decision;
          const decision = typeof hookResult === "string" ? hookResult : hookResult.decision;
          if (!isSameOrStricter(verdict.decision, decision)) {
            throw new JudgeContractError("afterJudge may only downgrade");
          }
          const current = resolveReviewerSandboxCacheState(
            input.source, toolName, input.mcpServerId, input.workerId, input.pluginId,
            input.hostShellExecutionPlan, input.disposableSubstrate,
          );
          const changed = policyChanged();
          return changed || !sameReviewerSandboxCacheState(sandboxState, current)
            ? { decision: decision === "allow" ? "ask" : decision,
                rationale: changed ? "Permission policy changed during judge review" : "Execution sandbox changed during judge review", fallback: "unavailable" }
            : hookResult;
        },
      },
    }, abortSignal);
    // Audit and the unchanged shadow reviewer can both await. Recheck the host snapshot after their last await before publishing any allow.
    const staleReason = (): string | undefined => {
      if (policyChanged()) return "Permission policy changed during judge review";
      const current = resolveReviewerSandboxCacheState(
        input.source, toolName, input.mcpServerId, input.workerId, input.pluginId,
        input.hostShellExecutionPlan, input.disposableSubstrate,
      );
      return sameReviewerSandboxCacheState(sandboxState, current) ? undefined : "Execution sandbox changed during judge review";
    };
    const recordStateFailure = (reason: string): Promise<JudgeOutcome> => resolveJudge(
      gate, request, {
        ...deps,
        hooks: { beforeJudge: () => ({ action: "short-circuit", decision: "ask", reason, fallback: "unavailable" }) },
      }, abortSignal,
    );
    let stale = staleReason();
    if (stale && outcome.judged && (outcome.decision === "allow" || outcome.fallback !== "unavailable")) outcome = await recordStateFailure(stale);
    if (!stale && !deps.settingsUnreadable && deps.settings.mode === "shadow") {
      const automatic = await this.dispatchJudge(toolName, input, lane, abortSignal, { ...context, baseline: true });
      stale = staleReason();
      if (!stale) return {
        outcome, ruleVerdict,
        baseline: reviewerResultForJudge(automatic),
      };
      outcome = await recordStateFailure(stale);
    }
    if (!outcome.judged || (!outcome.fallback && outcome.decidedBy !== reviewerStageId)) reviewer = undefined;
    return { outcome, ruleVerdict, ...(reviewer ? { reviewer } : {}) };
  }


}

// path-grant prune helpers
// Split single-path grant markers at the first :path: so drive colons survive. Move grants encode source/destination separately and are deliberately not pruned here; they retain tier checks and require an explicit two-path revocation policy before adding support.
const GRANT_PATH_MARKER = ":path:";

// Extract the absolute path a path-scoped grant pattern targets, or `null` when the pattern is not a path grant. Returns null for plain tool-name globs (`web_fetch`) AND for `move_file`'s `source:…:destination:…` pattern (see GRANT_PATH_MARKER — move grants are intentionally out of prune scope).
export function extractGrantPath(pattern: string): string | null {
  const idx = pattern.indexOf(GRANT_PATH_MARKER);
  if (idx < 0) return null;
  const tail = pattern.slice(idx + GRANT_PATH_MARKER.length);
  return tail.length > 0 ? tail : null;
}

// Every absolute path a grant pattern targets: the single `:path:` tail, or the `paths` list of a `<toolName>:{...,"paths":[...]}` key (`apply_patch`, whose one call can touch several files). Empty for any other pattern.
export function extractGrantPaths(pattern: string): string[] {
  const separator = pattern.indexOf(":");
  if (separator > 0 && pattern[separator + 1] === "{") {
    try {
      const parsed: unknown = JSON.parse(pattern.slice(separator + 1));
      const paths = typeof parsed === "object" && parsed !== null
        ? (parsed as { paths?: unknown }).paths
        : undefined;
      if (Array.isArray(paths) && paths.length > 0
        && paths.every((path) => typeof path === "string" && path.length > 0)) {
        return paths as string[];
      }
    } catch {
      // Not a JSON key; fall through to the single-path marker.
    }
  }
  const single = extractGrantPath(pattern);
  return single === null ? [] : [single];
}

// item-4 — decompose a pruned grant pattern into an auditable tuple. The tool-name is the prefix before GRANT_PATH_MARKER; the path is the tail (already validated non-null by the prune's `isUnderRoot` guard, but fall back to the whole pattern defensively). Only called on patterns that extractGrantPath returned non-null for.
function describePrunedGrant(pattern: string, tier: GrantTier | undefined): PrunedGrant {
  const idx = pattern.indexOf(GRANT_PATH_MARKER);
  const separator = pattern.indexOf(":");
  const toolName = idx > 0
    ? pattern.slice(0, idx)
    : separator > 0 && pattern[separator + 1] === "{" ? pattern.slice(0, separator) : pattern;
  const paths = extractGrantPaths(pattern);
  const path = paths.length > 0 ? paths.join(", ") : pattern;
  return { pattern, toolName, tier: normalizeTier(tier), path };
}

// Compare strict descendants without filesystem lookup; normalize separators and case defensively. Equal roots are excluded and separator boundaries prevent sibling-prefix matches.
export function isStrictPathDescendant(parent: string, child: string): boolean {
  const foldedParent = caseFoldForMatch(parent.replace(/\\/g, "/"));
  const foldedChild = caseFoldForMatch(child.replace(/\\/g, "/"));
  if (foldedChild === foldedParent) return false;
  const base = foldedParent.endsWith("/") ? foldedParent : `${foldedParent}/`;
  return foldedChild.startsWith(base);
}

// Graduated grant tier helpers
const TIER_RANK: Record<GrantTier, number> = { read: 0, write: 1 };

// Ordinal rank of a grant tier (read=0 < write=1).
export function tierRank(tier: GrantTier): number {
  return TIER_RANK[tier];
}

// The grant tier a category requires to be auto-allowed by a prior "Allow always" grant. `read` → read-tier; `write`/`shell`/`network`/`meta` → write-tier. `meta` deliberately requires write so that a read-tier grant cannot silently short-circuit a meta tool (e.g. agent_spawn). This is the single source of truth for the category→tier mapping; the executor imports it when stamping the tier onto a new grant so the grant-time tier and the check-time coverage predicate can never diverge.
export function requiredTier(category: ToolCategory): GrantTier {
  return category === "read" ? "read" : "write";
}

// Does a `granted` tier cover an invocation of `category`? A write grant covers every category; a read grant covers only read invocations.
export function grantCovers(granted: GrantTier, category: ToolCategory): boolean {
  return tierRank(granted) >= tierRank(requiredTier(category));
}

// External-boundary normalization for a persisted `tier` field. permissions.json is a user-editable file; an absent or corrupt `tier` denotes a legacy / untiered grant, which grandfathers to write-tier (most permissive — preserves the user's saved "Allow always"). Normalizing to read-tier instead would silently break saved grants (weakening) and is forbidden. This is the only sanctioned fallback in this module — it lives at the file boundary, not between internal callers.
export function normalizeTier(tier: unknown): GrantTier {
  return tier === "read" ? "read" : "write";
}

// Monotone merge — the higher-ranked of two tiers (undefined = take `b`).
/** The places the person's switch on a schedule covers for this call, or undefined where it does not hold. Read live: turning it off ends it. */
function scheduleFilesMembership(context: PermissionCheckContext): ((path: string) => boolean) | undefined {
  // A stage works in its own folder, and its confirmed range already limits every path.
  if (registeredUnattendedStageOf(context.sessionId) !== undefined) return unattendedStageChangesFiles(context.sessionId) ? () => true : undefined;
  const granted = turnExtensionPolicyContext.getStore()?.scheduleFiles;
  return granted !== undefined && granted.sessionId === context.sessionId && granted.holds() ? createProjectMembership(granted.projectRoot) : undefined;
}

function maxTier(a: GrantTier | undefined, b: GrantTier): GrantTier {
  if (a === undefined) return b;
  return tierRank(a) >= tierRank(b) ? a : b;
}

function isExistingFolder(path: string): boolean {
  return withLocalityDecision(() => {
    try { return localFs.stat(admitLocalRoute(path).verdict).isDirectory(); }
    catch (error) { rethrowLocalityFailure(error); return false; }
  });
}

function normalizeApprovalCacheKey(key: string | undefined): string | null {
  if (!key) return null;
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// DLP-mask a reviewer verdict's human-readable `reason`. Only the prose moves; `level` is the field every decision reads and is left exactly as the classifier produced it. Applied by {@link PermissionManager.dispatchReviewer} so no sink downstream — renderer event, sandbox audit, verdict cache — has to trust that a classifier (or a provider's error text) redacted its own output.
function redactVerdictReason(verdict: RiskVerdict): RiskVerdict {
  const masked = maskSensitiveData(verdict.reason).masked;
  return masked === verdict.reason ? verdict : { ...verdict, reason: masked };
}

// The version a load may publish: the bytes it parsed must still be on disk, and for a trusted file they must describe the rules it
// loaded. A withheld file loaded its restriction overlay, which no contents digest describes.
/** The names of the facts that differ between two readings; what they hold is not said. */
function changedFacts(before: string, now: string): string[] {
  const [old, current] = [JSON.parse(before), JSON.parse(now)] as [Record<string, unknown>, Record<string, unknown>];
  return Object.keys({ ...old, ...current }).filter(name => JSON.stringify(old[name]) !== JSON.stringify(current[name]));
}

function loadedUserRulesVersion(version: PersistedPolicyVersion | undefined, file: PermissionsFile | null): PersistedPolicyVersion | undefined {
  if (version === undefined || !isPersistedPolicyVersionCurrent(version)) return undefined;
  if (version.withheld === true) return version;
  return version.contentsDigest === sha256Hex(canonicalStringify(file)) ? version : undefined;
}

function sameRule(left: Pick<PermissionRule, "pattern" | "action">, right: Pick<PermissionRule, "pattern" | "action">): boolean {
  return left.pattern === right.pattern && left.action === right.action;
}
